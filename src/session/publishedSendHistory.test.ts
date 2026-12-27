/**
 * 公開 Track の送信履歴の単体テスト
 *
 * draft-ietf-moq-transport-23 §11.1.1 (Object Status) / §11.2.1 (Object Datagram) /
 * §2.1.2 (Object States) / §12.1 (条件 10):
 * END_OF_GROUP ビットと END_OF_GROUP / END_OF_TRACK ステータスが宣言する非存在の範囲と、
 * 実際に送った Object の矛盾を、確定前の予約も含めて検出することを確認する。
 */

import { test, assert } from "vite-plus/test";
import {
  PUBLISHED_SEND_HISTORY_GROUP_LIMIT,
  type PublishedSendHistory,
  type PublishedSendKind,
  type PublishedSendReservation,
  createPublishedSendHistory,
  disposePublishedSendHistory,
  reservePublishedSend,
} from "./publishedSendHistory";

/** 予約が成功することを確認して予約を返す */
function expectReserved(
  history: PublishedSendHistory,
  kind: PublishedSendKind,
  groupId: bigint,
  objectId: bigint,
  endOfGroupBit = false,
): PublishedSendReservation {
  const result = reservePublishedSend(history, kind, groupId, objectId, endOfGroupBit);
  if (!result.ok) {
    throw new Error(`予約が拒否された: ${result.detail}`);
  }
  return result.reservation;
}

/** 予約が矛盾で拒否されることを確認して detail を返す */
function expectConflict(
  history: PublishedSendHistory,
  kind: PublishedSendKind,
  groupId: bigint,
  objectId: bigint,
  endOfGroupBit = false,
): string {
  const result = reservePublishedSend(history, kind, groupId, objectId, endOfGroupBit);
  if (result.ok) {
    result.reservation.release();
    throw new Error("矛盾する予約が受け付けられた");
  }
  return result.detail;
}

test("実 Object と終端ビットの予約を確定し、矛盾する送信を拒否する", () => {
  const history = createPublishedSendHistory();
  expectReserved(history, "object", 5n, 5n, true).commit();
  // 終端ビット ID 5 を超える実 Object は拒否する
  assert.match(expectConflict(history, "object", 5n, 6n), /END_OF_GROUP was declared at object 5/);
  // 終端より小さい ID の通常 Object は妨げない
  expectReserved(history, "object", 5n, 4n).release();
  // 同じ ID の終端ビットの再送は妨げない
  expectReserved(history, "object", 5n, 5n, true).commit();
  // 既知の実 Object より小さい ID の終端宣言は拒否する
  assert.match(expectConflict(history, "object", 5n, 4n, true), /object 5 was already sent/);
  // END_OF_GROUP ステータスが終端ビットの位置以下なら拒否する
  assert.match(
    expectConflict(history, "endOfGroupStatus", 5n, 5n),
    /END_OF_GROUP was declared at object 5/,
  );
  // 終端ビットより大きい ID の END_OF_GROUP ステータスは妨げない
  expectReserved(history, "endOfGroupStatus", 5n, 6n).release();
  // 別 Group は妨げない
  expectReserved(history, "object", 6n, 0n).release();
});

test("END_OF_GROUP ステータスと END_OF_TRACK ステータスは終端ビットと矛盾するときだけ拒否する", () => {
  const history = createPublishedSendHistory();
  expectReserved(history, "endOfGroupStatus", 5n, 5n).commit();
  // END_OF_GROUP ステータス ID 5 の範囲にある終端ビットは拒否する
  assert.match(
    expectConflict(history, "object", 5n, 5n, true),
    /END_OF_GROUP status was declared at object 5/,
  );
  // 範囲外の終端ビットは妨げない
  expectReserved(history, "object", 5n, 4n, true).release();
  // 通常 Object と END_OF_GROUP ステータスの矛盾は、ビットに関係しないため検査しない
  expectReserved(history, "object", 5n, 6n).release();

  expectReserved(history, "endOfTrackStatus", 7n, 5n).commit();
  // END_OF_TRACK の Location 以上の終端ビットは拒否する
  assert.match(
    expectConflict(history, "object", 7n, 6n, true),
    /END_OF_TRACK was declared at group 7 object 5/,
  );
  // Location より前の終端ビットは妨げない
  expectReserved(history, "object", 7n, 4n, true).release();
  // 通常 Object と END_OF_TRACK ステータスの矛盾も検査しない
  expectReserved(history, "object", 7n, 6n).release();

  const reversed = createPublishedSendHistory();
  expectReserved(reversed, "object", 7n, 5n, true).commit();
  // END_OF_TRACK の Location が既知の終端ビット以前なら拒否する
  assert.match(
    expectConflict(reversed, "endOfTrackStatus", 7n, 5n),
    /END_OF_GROUP was declared at group 7 object 5/,
  );
  assert.match(
    expectConflict(reversed, "endOfTrackStatus", 7n, 4n),
    /END_OF_GROUP was declared at group 7 object 5/,
  );
  // Location が終端ビットより後なら妨げない
  expectReserved(reversed, "endOfTrackStatus", 7n, 6n).release();
});

test("未確定の予約も矛盾として扱い、解除すると制約を消す", () => {
  const history = createPublishedSendHistory();
  const endOfGroup = expectReserved(history, "object", 5n, 5n, true);
  // 未確定の終端ビットを超える実 Object は拒否する
  assert.match(expectConflict(history, "object", 5n, 6n), /END_OF_GROUP was declared at object 5/);
  endOfGroup.release();
  // 予約を解除すると制約が消え、再送できる
  const object = expectReserved(history, "object", 5n, 6n);
  // 未確定の実 Object より小さい ID の終端宣言は拒否する
  assert.match(expectConflict(history, "object", 5n, 5n, true), /object 6 was already sent/);
  object.release();
  expectReserved(history, "object", 5n, 5n, true).release();
});

test("確定は初回確定順で直近 1024 Group を保持し、予約は件数上限で捨てない", () => {
  const history = createPublishedSendHistory();
  for (let group = 0; group < PUBLISHED_SEND_HISTORY_GROUP_LIMIT; group += 1) {
    expectReserved(history, "object", BigInt(group), 0n).commit();
  }
  assert.equal(history.groups.size, PUBLISHED_SEND_HISTORY_GROUP_LIMIT);
  // 既存 Group への再確定は初回確定順を変えない (Group 0 が最古のまま)
  expectReserved(history, "object", 0n, 1n, true).commit();
  // 上限を超えると最古の Group 0 が破棄される
  expectReserved(history, "object", BigInt(PUBLISHED_SEND_HISTORY_GROUP_LIMIT), 0n).commit();
  assert.equal(history.groups.size, PUBLISHED_SEND_HISTORY_GROUP_LIMIT);
  assert.isFalse(history.groups.has(0n));
  // 追跡外の Group 0 では、終端ビットの宣言を見失う
  expectReserved(history, "object", 0n, 2n).release();
  // 残っている新しい Group では終端ビットが有効
  const newest = BigInt(PUBLISHED_SEND_HISTORY_GROUP_LIMIT);
  expectReserved(history, "object", newest, 5n, true).commit();
  expectConflict(history, "object", newest, 6n);

  const pendingHistory = createPublishedSendHistory();
  const reservations: PublishedSendReservation[] = [];
  for (let group = 0; group < 1100; group += 1) {
    reservations.push(expectReserved(pendingHistory, "object", BigInt(group), 0n));
  }
  assert.equal(pendingHistory.reservations.size, 1100);
  // 1100 件の未確定の予約が捨てられておらず、最後の Group の予約と矛盾を検出できる
  expectReserved(pendingHistory, "object", 1099n, 5n, true);
  expectConflict(pendingHistory, "object", 1099n, 6n);
  for (const reservation of reservations) {
    reservation.release();
  }
});

test("END_OF_TRACK の終端境界は Group の上限と別に保持される", () => {
  const history = createPublishedSendHistory();
  expectReserved(history, "endOfTrackStatus", 0n, 0n).commit();
  for (let group = 0; group < PUBLISHED_SEND_HISTORY_GROUP_LIMIT; group += 1) {
    expectReserved(history, "object", BigInt(group), 1n).commit();
  }
  // 上限を超えて Group 0 の確定履歴が破棄されても、END_OF_TRACK の境界は残る
  expectReserved(history, "object", BigInt(PUBLISHED_SEND_HISTORY_GROUP_LIMIT), 0n).commit();
  assert.isFalse(history.groups.has(0n));
  assert.deepEqual(history.endOfTrackLocation, { group: 0n, object: 0n });
  // 既知の終端ビットがない Group 0 でも、END_OF_TRACK の範囲内の終端ビットは拒否する
  assert.match(
    expectConflict(history, "object", 0n, 5n, true),
    /END_OF_TRACK was declared at group 0 object 0/,
  );
});

test("解放後は予約せず、遅れて完了した書き込みで履歴を復活させない", () => {
  const history = createPublishedSendHistory();
  const pending = expectReserved(history, "object", 5n, 5n, true);
  expectReserved(history, "object", 6n, 0n).commit();
  expectReserved(history, "endOfTrackStatus", 7n, 0n).commit();
  disposePublishedSendHistory(history);
  assert.isTrue(history.disposed);
  assert.equal(history.groups.size, 0);
  assert.equal(history.reservations.size, 0);
  // 解放前に作った予約の確定は無視する
  pending.commit();
  assert.equal(history.groups.size, 0);
  // 解放後の予約は no-op で、確定しても履歴を復活させない
  const afterDispose = expectReserved(history, "object", 5n, 6n);
  afterDispose.commit();
  assert.equal(history.groups.size, 0);
  assert.isNull(history.endOfTrackLocation);
});

test("未確定の END_OF_GROUP / END_OF_TRACK ステータスも終端ビットとの矛盾を検査する", () => {
  const history = createPublishedSendHistory();
  const status = expectReserved(history, "endOfGroupStatus", 5n, 5n);
  // 未確定の END_OF_GROUP ステータスの範囲にある終端ビットは拒否する
  assert.match(
    expectConflict(history, "object", 5n, 5n, true),
    /END_OF_GROUP status was declared at object 5/,
  );
  status.release();
  const endOfGroup = expectReserved(history, "object", 5n, 5n, true);
  // 未確定の終端ビットと矛盾する END_OF_GROUP ステータスは拒否する
  assert.match(
    expectConflict(history, "endOfGroupStatus", 5n, 5n),
    /END_OF_GROUP was declared at object 5/,
  );
  endOfGroup.release();

  const endOfTrack = expectReserved(history, "endOfTrackStatus", 5n, 5n);
  assert.match(
    expectConflict(history, "object", 5n, 5n, true),
    /END_OF_TRACK was declared at group 5 object 5/,
  );
  endOfTrack.release();
  const bit = expectReserved(history, "object", 5n, 5n, true);
  assert.match(
    expectConflict(history, "endOfTrackStatus", 5n, 5n),
    /END_OF_GROUP was declared at group 5 object 5/,
  );
  bit.release();
});

test("予約の二重 commit / release と解放後の確定は履歴を変えない", () => {
  const history = createPublishedSendHistory();
  const reservation = expectReserved(history, "object", 5n, 5n, true);
  reservation.commit();
  reservation.commit();
  reservation.release();
  assert.deepEqual(history.groups.get(5n), {
    maxObjectId: 5n,
    endOfGroupBitId: 5n,
    endOfGroupStatusId: undefined,
  });
  const released = expectReserved(history, "object", 5n, 4n);
  released.release();
  released.release();
  released.commit();
  assert.equal(history.reservations.size, 0);
  // release 後の commit は no-op で、確定履歴を変えない
  assert.equal(history.groups.get(5n)?.maxObjectId, 5n);
});

test("破棄された Group を再確定すると新しい Group として末尾に追加する", () => {
  const history = createPublishedSendHistory();
  for (let group = 0; group <= PUBLISHED_SEND_HISTORY_GROUP_LIMIT; group += 1) {
    expectReserved(history, "object", BigInt(group), 0n).commit();
  }
  // 上限を超えたため最古の Group 0 が破棄される。
  assert.isFalse(history.groups.has(0n));
  assert.isTrue(history.groups.has(1n));
  assert.equal(history.groups.size, PUBLISHED_SEND_HISTORY_GROUP_LIMIT);
  // 破棄された Group 0 を再確定すると末尾へ追加され、次の最古である Group 1 が破棄される。
  expectReserved(history, "object", 0n, 0n).commit();
  assert.isTrue(history.groups.has(0n));
  assert.isFalse(history.groups.has(1n));
  assert.equal(history.groups.size, PUBLISHED_SEND_HISTORY_GROUP_LIMIT);
});
