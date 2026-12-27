/**
 * 公開 Track の送信履歴
 *
 * draft-ietf-moq-transport-23 §11.1.1 (Object Status) / §11.2.1 (Object Datagram) /
 * §2.1.2 (Object States) / §12.1 (条件 10):
 * END_OF_GROUP ビットは同じ Group のより大きい ID の Object が存在しないことを示し、
 * END_OF_GROUP ステータスは指定 ID 以上、END_OF_TRACK ステータスは指定 Location 以上を
 * 非存在とする。終端ビット付き Datagram 自身も実 Object として扱い、これらの宣言と
 * 実際に送った Object が矛盾しないよう、同じ Track の全 PUBLISH subscription で履歴を
 * 共有する。検査するのは終端ビットに関係する矛盾だけであり、通常の Object と
 * END_OF_GROUP / END_OF_TRACK ステータスの矛盾はこの履歴では検査しない (対象外)。
 * 非存在を保証する責任はアプリケーションに残る。
 *
 * 確定は WebTransport への Object 本体の書き込み成功時だけに行う。予約は確定前の
 * 送信を仮の状態として扱い、先の予約と矛盾する呼び出しも拒否する。確定履歴は
 * 初回確定順に直近 1024 Group だけを保持し、最古の Group から破棄する。この上限は
 * 仕様値ではなく、破棄された Group の確定履歴に依存する矛盾は検出できない。
 * END_OF_TRACK の終端境界は Group の上限と関係なく別に保持する。
 *
 * 引用した節番号は draft-ietf-moq-transport-23 時点のものであり、将来変更される
 * 可能性がある。
 */

import type { Location } from "../message/types";
import { compareLocations } from "./params";

/** 確定した Group の履歴 */
interface PublishedSendGroupHistory {
  /** 実 Object の最大 ID (終端ビット付き Datagram を含む) */
  maxObjectId: bigint | undefined;
  /** 終端ビットで宣言した終端 ID (最小) */
  endOfGroupBitId: bigint | undefined;
  /** END_OF_GROUP ステータスが宣言した ID (最小) */
  endOfGroupStatusId: bigint | undefined;
}

/** 送信履歴で追跡する送信の種別 */
export type PublishedSendKind = "object" | "endOfGroupStatus" | "endOfTrackStatus";

/** 未確定の送信 */
interface PublishedSendPending {
  readonly kind: PublishedSendKind;
  readonly groupId: bigint;
  readonly objectId: bigint;
  readonly endOfGroupBit: boolean;
}

/** 同じ Track の購読で共有する送信履歴 */
export interface PublishedSendHistory {
  /** 確定した Group の履歴 (初回確定順) */
  readonly groups: Map<bigint, PublishedSendGroupHistory>;
  /** 未確定の送信 (予約 ID → 内容) */
  readonly reservations: Map<number, PublishedSendPending>;
  nextReservationId: number;
  /** Track 全体の END_OF_TRACK の終端境界 (指定 Location 以上が非存在) */
  endOfTrackLocation: Location | null;
  /** 解放済み。以後の予約と確定を無視する */
  disposed: boolean;
}

/** 送信の予約 */
export interface PublishedSendReservation {
  /** WebTransport への書き込み成功時に呼ぶ。確定して予約を消す */
  commit(): void;
  /** 見送りや失敗時に呼ぶ。予約だけを消す */
  release(): void;
}

/** 予約の結果 */
type PublishedSendReserveResult =
  | { readonly ok: true; readonly reservation: PublishedSendReservation }
  | { readonly ok: false; readonly detail: string };

/** 確定履歴で保持する Group の上限 */
export const PUBLISHED_SEND_HISTORY_GROUP_LIMIT = 1024;

const NOOP_RESERVATION: PublishedSendReservation = {
  commit: () => {},
  release: () => {},
};

/** 送信履歴を作る */
export function createPublishedSendHistory(): PublishedSendHistory {
  return {
    groups: new Map(),
    reservations: new Map(),
    nextReservationId: 1,
    endOfTrackLocation: null,
    disposed: false,
  };
}

/**
 * 送信履歴を解放する
 *
 * 公開 Track またはセッションの終了で呼ぶ。解放後は予約を作らず、遅れて完了した
 * 書き込みで履歴を復活させない。
 */
export function disposePublishedSendHistory(history: PublishedSendHistory): void {
  history.disposed = true;
  history.groups.clear();
  history.reservations.clear();
  history.endOfTrackLocation = null;
}

/**
 * 送信を予約する
 *
 * 確定済みと予約中の内容の両方に対して矛盾を検査する。矛盾がなければ予約 ID を
 * 発行し、commit / release で確定と解除を行う。予約は件数上限で捨てない。
 */
export function reservePublishedSend(
  history: PublishedSendHistory,
  kind: PublishedSendKind,
  groupId: bigint,
  objectId: bigint,
  endOfGroupBit = false,
): PublishedSendReserveResult {
  if (history.disposed) {
    // Track の終了後に遅れて届いた書き込みで履歴を復活させない
    return { ok: true, reservation: NOOP_RESERVATION };
  }
  const conflict = findPublishedSendConflict(history, kind, groupId, objectId, endOfGroupBit);
  if (conflict !== null) {
    return { ok: false, detail: conflict };
  }
  const id = history.nextReservationId;
  history.nextReservationId += 1;
  history.reservations.set(id, { kind, groupId, objectId, endOfGroupBit });
  let settled = false;
  return {
    ok: true,
    reservation: {
      commit: () => {
        if (settled) return;
        settled = true;
        if (history.disposed) return;
        commitPublishedSend(history, id);
      },
      release: () => {
        if (settled) return;
        settled = true;
        history.reservations.delete(id);
      },
    },
  };
}

/**
 * 確定済みと予約中の内容に対する矛盾を返す
 *
 * 矛盾がなければ null を返す。
 */
function findPublishedSendConflict(
  history: PublishedSendHistory,
  kind: PublishedSendKind,
  groupId: bigint,
  objectId: bigint,
  endOfGroupBit: boolean,
): string | null {
  if (kind === "endOfTrackStatus") {
    const maxBit = maxEndOfGroupBitLocation(history);
    if (maxBit !== null && compareLocations(maxBit, { group: groupId, object: objectId }) >= 0) {
      return `cannot declare END_OF_TRACK at group ${groupId} object ${objectId}: END_OF_GROUP was declared at group ${maxBit.group} object ${maxBit.object}`;
    }
    return null;
  }
  // 同じ Group の確定履歴と予約だけを見る。全 Group の複製は行わない。
  const group = effectiveGroupHistory(history, groupId);
  if (kind === "endOfGroupStatus") {
    if (group?.endOfGroupBitId !== undefined && group.endOfGroupBitId >= objectId) {
      return `cannot declare END_OF_GROUP at group ${groupId} object ${objectId}: END_OF_GROUP was declared at object ${group.endOfGroupBitId}`;
    }
    return null;
  }
  // 実 Object (終端ビット付き Datagram を含む)
  if (group?.endOfGroupBitId !== undefined && objectId > group.endOfGroupBitId) {
    return `cannot send object at group ${groupId} object ${objectId}: END_OF_GROUP was declared at object ${group.endOfGroupBitId}`;
  }
  if (!endOfGroupBit) return null;
  // 終端ビット付き Datagram 自身も実 Object として扱い、既知の実 Object の最大 ID と
  // END_OF_GROUP / END_OF_TRACK ステータスが宣言する非存在の範囲を検査する
  if (group?.maxObjectId !== undefined && group.maxObjectId > objectId) {
    return `cannot declare END_OF_GROUP at group ${groupId} object ${objectId}: object ${group.maxObjectId} was already sent`;
  }
  if (group?.endOfGroupStatusId !== undefined && objectId >= group.endOfGroupStatusId) {
    return `cannot declare END_OF_GROUP at group ${groupId} object ${objectId}: END_OF_GROUP status was declared at object ${group.endOfGroupStatusId}`;
  }
  const end = effectiveEndOfTrackLocation(history);
  if (end !== null) {
    if (compareLocations({ group: groupId, object: objectId }, end) >= 0) {
      return `cannot declare END_OF_GROUP at group ${groupId} object ${objectId}: END_OF_TRACK was declared at group ${end.group} object ${end.object}`;
    }
  }
  return null;
}

/**
 * 同じ Group の確定履歴と予約から、確定後の状態を計算する
 *
 * 確定済みの Group はそのまま参照し、走査するのは予約だけにする。送信のたびに
 * 1024 Group の履歴を複製することを避ける。
 */
function effectiveGroupHistory(
  history: PublishedSendHistory,
  groupId: bigint,
): PublishedSendGroupHistory | undefined {
  const committed = history.groups.get(groupId);
  let maxObjectId = committed?.maxObjectId;
  let endOfGroupBitId = committed?.endOfGroupBitId;
  let endOfGroupStatusId = committed?.endOfGroupStatusId;
  let hasPending = false;
  for (const pending of history.reservations.values()) {
    if (pending.kind === "endOfTrackStatus" || pending.groupId !== groupId) continue;
    hasPending = true;
    if (pending.kind === "object") {
      maxObjectId = maxBigint(maxObjectId, pending.objectId);
      if (pending.endOfGroupBit) {
        endOfGroupBitId = minBigint(endOfGroupBitId, pending.objectId);
      }
    } else {
      endOfGroupStatusId = minBigint(endOfGroupStatusId, pending.objectId);
    }
  }
  // 予約がない場合は複製せずに確定済みの履歴をそのまま返す。
  if (!hasPending) return committed;
  return { maxObjectId, endOfGroupBitId, endOfGroupStatusId };
}

/** 確定履歴と予約の両方から END_OF_TRACK の終端境界を返す */
function effectiveEndOfTrackLocation(history: PublishedSendHistory): Location | null {
  let endOfTrackLocation = history.endOfTrackLocation;
  for (const pending of history.reservations.values()) {
    if (pending.kind === "endOfTrackStatus") {
      endOfTrackLocation = minLocation(endOfTrackLocation, {
        group: pending.groupId,
        object: pending.objectId,
      });
    }
  }
  return endOfTrackLocation;
}

/** 確定履歴へ反映する */
function commitPublishedSend(history: PublishedSendHistory, id: number): void {
  const pending = history.reservations.get(id);
  if (pending === undefined) return;
  history.reservations.delete(id);
  if (pending.kind === "endOfTrackStatus") {
    history.endOfTrackLocation = minLocation(history.endOfTrackLocation, {
      group: pending.groupId,
      object: pending.objectId,
    });
    return;
  }
  const group = ensureGroupHistory(history, pending.groupId);
  if (pending.kind === "endOfGroupStatus") {
    group.endOfGroupStatusId = minBigint(group.endOfGroupStatusId, pending.objectId);
    return;
  }
  group.maxObjectId = maxBigint(group.maxObjectId, pending.objectId);
  if (pending.endOfGroupBit) {
    group.endOfGroupBitId = minBigint(group.endOfGroupBitId, pending.objectId);
  }
}

/**
 * Group の履歴を返し、初回確定なら末尾に追加する
 *
 * いったん破棄された Group を再確定した場合も、新しい Group として末尾に追加する。
 */
function ensureGroupHistory(
  history: PublishedSendHistory,
  groupId: bigint,
): PublishedSendGroupHistory {
  const existing = history.groups.get(groupId);
  if (existing !== undefined) return existing;
  const group = emptyGroup();
  history.groups.set(groupId, group);
  while (history.groups.size > PUBLISHED_SEND_HISTORY_GROUP_LIMIT) {
    const oldest = history.groups.keys().next();
    if (oldest.done === true) break;
    history.groups.delete(oldest.value);
  }
  return group;
}

/** 全 Group の終端ビットの最大 Location を返す (END_OF_TRACK の判定時だけ呼ぶ) */
function maxEndOfGroupBitLocation(history: PublishedSendHistory): Location | null {
  let max: Location | null = null;
  for (const [groupId, group] of history.groups) {
    if (group.endOfGroupBitId === undefined) continue;
    const location: Location = { group: groupId, object: group.endOfGroupBitId };
    if (max === null || compareLocations(location, max) > 0) max = location;
  }
  for (const pending of history.reservations.values()) {
    if (pending.kind !== "object" || !pending.endOfGroupBit) continue;
    const location: Location = { group: pending.groupId, object: pending.objectId };
    if (max === null || compareLocations(location, max) > 0) max = location;
  }
  return max;
}

function emptyGroup(): PublishedSendGroupHistory {
  return {
    maxObjectId: undefined,
    endOfGroupBitId: undefined,
    endOfGroupStatusId: undefined,
  };
}

function minLocation(left: Location | null, right: Location): Location {
  if (left === null) return { ...right };
  return compareLocations(left, right) <= 0 ? left : { ...right };
}

function maxBigint(left: bigint | undefined, right: bigint): bigint {
  return left === undefined || right > left ? right : left;
}

function minBigint(left: bigint | undefined, right: bigint): bigint {
  return left === undefined || right < left ? right : left;
}
