# 要求した Track が catalog に無いことを型付きで通知する

- Created: 2026-12-14
- Completed: {YYYY-MM-DD}
- Branch: feature/change-missing-track-notification
- Polished: 2026-12-14

## 目的

`MediaSubscriberOptions` で音声または映像を要求しても、catalog に該当する Track が無い場合は `onError` が呼ばれたうえで `start()` が成功し、その Track だけが欠ける。公開ドキュメントは `onError` を「購読の失敗」と定義しているが、実装では保留キュー・復号前遅延の上限超過、catalog の不備、復号器のエラーなどにも使われている。`onError` の引数だけでは原因を型で判別できず、アプリはメッセージ文字列や `mediaStream` の走査に頼っている。`start()` の成否と Track の不在の関係も公開ドキュメントに書かれていない。

区別できないと、表示のフォールバック (映像なしで音声だけを表示する、音声なしで映像だけを表示する、再接続する) を選べない。要求した Track が catalog に無いことを型付きで通知し、`start()` の成功・失敗の契約を公開ドキュメントに明記する。

既存の `onError` で Track の不在を扱っていたアプリは、この変更で通知を受け取れなくなる。`onTrackMissing` へ移行する必要がある (破壊的変更)。

## 現状

- catalog の受信後に、要求された音声と映像の Track を catalog から解決する。解決規則は次のとおりとする
  - 要求した role (`audio` / `video`) の候補の Track に絞り込む
  - その role の候補が空のときだけ、catalog の全 Track から role 未指定で名前が一致する Track を探す (role 省略カタログのフォールバック)
  - 候補が非空のときは、`audio.trackName` / `video.trackName` を指定した場合は名前が一致する候補だけを採り、省略した場合は既定名 (`"audio"` / `"video"`) の候補を優先し、無ければその role の先頭の候補を採る。別の role の同じ名前の Track は選ばない
- 解決できない場合は、メディアごとに `MediaSubscriberCallbacks.onError` へ素の `Error` (`audio track '<name>' not found in catalog` など) を 1 回渡し、そのメディアの Track 情報を null にする
- 解決できたもう一方のメディアは購読を続け、`start()` は成功する。音声と映像の両方を解決できない場合も `start()` は成功し、state は `"active"` になり、`mediaStream` は要求したメディアのトラックを含まない
- 音声と映像の両方が無い場合、`onError` は音声、映像の順に 2 回呼ばれる
- 公開ドキュメントには「トラックを解決できない場合は `onError` で通知し、解決できたもう一方のメディアは購読する」とだけ書かれており、`start()` が成功すること、両方とも無い場合の扱い、型付きで不在を読む方法は書かれていない
- Track の解決は `createOutputStream`、`setupDecoders`、`subscribeMediaTracks` より前に実行される。その後のセットアップや購読が失敗すると `start()` は失敗し、`onError` が呼ばれる
- 同じ `onError` は購読の失敗 (SUBSCRIBE の拒否、エラーを示す Status Code の PUBLISH_DONE、`RequestError` など) にも使われており、購読の失敗以外の用途も複数ある
- catalog の形式自体が不正な場合は、初回は `onError` を呼んだ後に受信タイムアウトで `start()` が失敗し、確立後は `onError` のみで購読は続く
- 確立後のセッション切断では `onClose` を 1 回呼び (`onError` は解放の失敗時だけ)、`start()` 実行中の切断では開始が失敗して `onError` と `onClose` が呼ばれ得る

## 設計方針

Track の不在を購読の失敗から分離し、専用のコールバックで 1 回だけ通知する。

- `MediaSubscriberCallbacks` に `onTrackMissing?: (missing: MissingTrackInfo) => void` を追加する。公開型 `MissingTrackInfo` は `kind` (`"audio"` / `"video"`) と `trackName` (要求した名前。省略時は既定名) を持つ。`MissingTrackInfo` は他の公開型と同じくパッケージのルートから export する
- `onTrackMissing` は catalog から Track を解決した時点で、解決できなかったメディアごとに 1 回呼ぶ。音声と映像の両方が無い場合は音声、映像の順に 2 回呼ぶ
- `onTrackMissing` は catalog の解決時に通知し、その後の `start()` の失敗で取り消さない。片方のメディアが catalog に無く、もう片方のセットアップや購読が失敗した場合も、不在の通知は残り、`start()` の失敗は `onError` が通知する
- Track の不在それ自体の通知では `onError` を呼ばない。不在は失敗ではないため、購読の失敗を表す `onError` から外す (復号器のエラーを分離する issue 1040 と同じ方向)
- 本 issue は Track の不在だけを分離する。Track の不在以外の `onError` の既存の通知 (catalog の不備、保留キュー・復号前遅延の上限超過、`targetLatency` の競合、`start()` の失敗、セッション全体のエラーなど) の分類と公開ドキュメントの記述は変えない
- `start()` は従来どおり成功する。要求したメディアの一部だけが無い場合は、解決できたメディアの購読を続ける。すべて無い場合も `start()` は成功し、state は `"active"` になる
- `onTrackMissing` は `start()` の実行中に呼ばれる。`start()` の解決後には呼ばれない。`stop()` からの再 `start()` では、その購読期間の catalog に対して改めて呼ぶ
- `onTrackMissing` の例外は `start()` の失敗として扱い、確保済みの資源を解放する既存の巻き戻しに乗せる。この開始の失敗では、既存の開始失敗の経路で `onError` にその例外が渡る (不在の通知そのものでは `onError` を呼ばない)
- 通知の対象は catalog の解決結果だけにする。`trackName` の指定が無いときの既定名と role の探索も、指定あり・なしのどちらでも従来の解決規則を変えない
- catalog の形式自体が不正な場合と、購読の生成に失敗した場合は Track の不在ではないため、従来どおり `onError` と `start()` の失敗を使う (確立後の不正 catalog では `start()` は失敗せず `onError` のみ)

### ドキュメント

- 高レベル API のドキュメントに `onTrackMissing` と `MissingTrackInfo` を追加する
- `start()` の成功・失敗の契約 (不在でも成功する、一部だけ欠けても残りを購読する、すべて無い場合の `state` と `mediaStream`)、`onError` との区別、不在以外の `onError` の用途は変えないことを書く
- Track の探索規則 (role の絞り込み、role 省略カタログのフォールバック、既定名、別 role を選ばないこと) を現在の実装に合わせて書く

### 対象外

- `onError` の別の用途の分離 (復号器のエラーは issue 1040)
- 最初の catalog に無かった音声や映像の Track が後の catalog で増えたときの再解決
- 変更履歴の更新 (MOQT の RFC ドラフト中の特別ルール)

## 完了条件

- catalog に音声が無く映像がある場合、`onTrackMissing` が `kind: "audio"` で 1 回呼ばれ、映像の購読が続き、`start()` が成功する
- catalog に音声と映像の両方が無い場合、`onTrackMissing` が音声、映像の順に 2 回呼ばれ、`start()` が成功する。`onError` は呼ばれない
- `audio.trackName` / `video.trackName` を指定した場合、その名前で解決できなければ `trackName` に指定した名前が入る。省略した場合は既定名が入る
- role 省略カタログで、候補が空のとき role が未指定で名前が一致する Track のフォールバック解決が従来どおり動き、`onTrackMissing` は呼ばれない
- 購読の失敗そのものを Track の不在として通知しない。`start()` 実行中の SUBSCRIBE の失敗やセッション切断、エラーを示す Status Code の PUBLISH_DONE では `onTrackMissing` を追加で呼ばない
- 確立後のセッション切断では `onTrackMissing` を呼ばず、既存どおり `onClose` を呼ぶ (解放が失敗した場合だけ `onError`)。`start()` 実行中の切断では既存どおり `start()` が失敗し、`onError` と `onClose` が呼ばれ得る
- 片方のメディアが不在でもう片方のセットアップまたは購読が失敗した場合、不在の `onTrackMissing` は呼ばれたままで、`start()` は失敗し、`onError` に失敗理由が渡る
- `onTrackMissing` が例外を投げた場合、`start()` が失敗して確保済みの資源が解放され、`onError` にその例外が渡る
- Track の不在の通知、両方とも無い場合の通知の順序、購読の失敗との区別を固定するテストがある
- 公開型 `MissingTrackInfo` がパッケージのルートから export される
- 高レベル API の公開ドキュメントに、`onTrackMissing`、`MissingTrackInfo`、`start()` の成功・失敗の契約、両方とも無い場合の state と `mediaStream` の扱い、`onError` との区別、探索規則を記述する
- 既存のチェック (整形・lint・型チェック) とテストが通る

変更履歴は MOQT RFC ドラフト中のため更新しない。

## 参照

- draft-ietf-moq-msf-02 §5 (Catalog) / §5.2.7 (Track role)
- 公開型 `MediaSubscriberOptions`、`MediaSubscriberCallbacks`、`MediaSubscriber`
- シンボル: `CatalogSubscription.extractTrackInfo`、`resolveTrackInfo`、`getAudioTracks`、`getVideoTracks`、`DEFAULT_AUDIO_TRACK_NAME`、`DEFAULT_VIDEO_TRACK_NAME`
- issue 1032 (open。`onError` の判定。不在以外の用途は変えない)
- issue 1040 (open。復号器のエラーを `onDecoderError` へ分離する)
- issue 1042 (open。catalog の更新で変わった Track の宣言の追随。最初の catalog に無かった Track の追加は対象外)

## 解決方法

{未着手}
