# LOCMAF の任意項目がないだけでカタログを拒否しない

- Created: 2026-12-27
- Completed: {YYYY-MM-DD}
- Branch: feature/fix-locmaf-optional-fields
- Polished: 2026-12-27

## 目的

draft-einarsson-moq-locmaf-02 §5 は LOCMAF の全 role に `packagingMetadata` と `initRef` および MSF の共通項目を要求する。draft-ietf-moq-msf-02 §5.2.4.1 の `loc` や draft-ietf-moq-cmsf-02 §3.7.2 の `cmaf` に固有の必須条件で、正当な `locmaf` トラックを拒否しないようにする。

## 現状

- CMSF の catalog モジュールの `sanitizeCmsfTrack` は `locmaf` の version と `initRef` を確認した後、`packaging` を `loc` に置き換えた複製を MSF の検証に渡す。元の packaging では不要な role 別の制約も適用される。
- `buildCmafHeader` で作った初期化データを参照し `version=0.4` を指定したカタログで、VP9 の video から `framerate`、Opus の audiodescription から `lang` をそれぞれ省くと、`decodeCmsfCatalog` と購読側の `processCatalogPayload` で拒否される。

## 設計方針

- 元の packaging を判別できる形で共通の検証を再利用し、`locmaf` に `loc` 専用の必須項目表を適用しない。任意項目に仮の値を補わない。`tracks` と `publishTracks` のどちらでも同じ規則とする。
- MSF §5.2.19 は固有のコーデックを持つトラックに `codec` を要求する。`locmaf` では MSF §5.2.7 の role を手掛かりに、`video`、`audio`、`audiodescription`、`signlanguage` の 4 種で引き続き `codec` を必須とする。後ろの 2 種は現在 `loc` 専用の表だけで欠落を検出しているため、`validateRoleSpecificRules` の既存検査だけに頼らない。
- `video` と `audio` の `bitrate`、音声コーデック指定時の `samplerate` と `channelConfig` などの共通検証、指定された任意項目の型検査、初期化データの参照、対応 version の確認は残す。`loc` と `cmaf` 自体の検査は緩めない。

## 完了条件

- 上記 2 例を CMSF のカタログ検証と購読時の処理で受理し、省略した項目が省略されたままになることをテストする。
- `locmaf` の上記 4 種の role で `codec` の欠落を引き続き拒否することを `tracks` と `publishTracks` の両方でテストする。`audiodescription` の `lang` と `signlanguage` の `framerate` は省略できることも確認する。
- `initRef` の欠落、参照切れ、version の欠落・非対応、不正な任意項目を引き続き拒否する。`loc` と `cmaf` の既存制約も確認する。
