import {
  sortRecords,
  type AuthContext,
  type LiveQueryServerFrame,
  type OrderByClause,
  type QueryRequest,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { matchesWhere } from "@flamingo/core";
import { queryScopeOf } from "../database-query.ts";
import { sendWsFrame } from "../live-socket-auth.ts";
import type { DepSubRow, LiveQueryContext } from "./types.ts";

export function clearSocketSubscriptionsSync(ctx: LiveQueryContext, socketId: string): void {
  ctx.deps.sql.exec("DELETE FROM _live_subscriptions WHERE socket_id = ?", socketId);
  clearLiveSubTrackingSync(ctx, socketId);
  const keyPrefix = `${socketId}:`;
  for (const k of ctx.subRateState.keys()) if (k.startsWith(keyPrefix)) ctx.subRateState.delete(k);
  for (const k of ctx.pendingSnapshots.keys()) if (k.startsWith(keyPrefix)) ctx.pendingSnapshots.delete(k);
}

export function clearLiveSubTrackingSync(ctx: LiveQueryContext, socketId: string, subId?: string): void {
  if (subId !== undefined) {
    ctx.deps.sql.exec("DELETE FROM _live_sub_deps WHERE socket_id = ? AND sub_id = ?", socketId, subId);
    ctx.deps.sql.exec("DELETE FROM _live_sub_members WHERE socket_id = ? AND sub_id = ?", socketId, subId);
  } else {
    ctx.deps.sql.exec("DELETE FROM _live_sub_deps WHERE socket_id = ?", socketId);
    ctx.deps.sql.exec("DELETE FROM _live_sub_members WHERE socket_id = ?", socketId);
  }
}

export function recordLiveSubDepsSync(
  ctx: LiveQueryContext,
  socketId: string,
  subId: string,
  deps: Iterable<string>,
): void {
  for (const depPath of deps) {
    ctx.deps.sql.exec(
      "INSERT OR IGNORE INTO _live_sub_deps (socket_id, sub_id, dep_path) VALUES (?, ?, ?)",
      socketId,
      subId,
      depPath,
    );
  }
}

export function setLiveSubMemberSync(
  ctx: LiveQueryContext,
  socketId: string,
  subId: string,
  recordPath: string,
  present: boolean,
): void {
  if (present) {
    ctx.deps.sql.exec(
      "INSERT OR IGNORE INTO _live_sub_members (socket_id, sub_id, record_path) VALUES (?, ?, ?)",
      socketId,
      subId,
      recordPath,
    );
  } else {
    ctx.deps.sql.exec(
      "DELETE FROM _live_sub_members WHERE socket_id = ? AND sub_id = ? AND record_path = ?",
      socketId,
      subId,
      recordPath,
    );
  }
}

export function isLiveSubMemberSync(
  ctx: LiveQueryContext,
  socketId: string,
  subId: string,
  recordPath: string,
): boolean {
  const row = ctx.deps.sql
    .exec<{ c: number }>(
      "SELECT 1 AS c FROM _live_sub_members WHERE socket_id = ? AND sub_id = ? AND record_path = ? LIMIT 1",
      socketId,
      subId,
      recordPath,
    )
    .toArray()[0];
  return Boolean(row);
}

/**
 * The first `limit` documents a subscription's filter matches that `accept` takes, with the same
 * indexes, scan limits and order as the initial snapshot.
 */
export function firstAcceptedForSubSync(
  ctx: LiveQueryContext,
  sub: Pick<DepSubRow, "collection_path" | "collection_group" | "recursive">,
  filter: Pick<QueryRequest, "where" | "orderBy">,
  limit: number,
  accept: (record: RecordEnvelope) => boolean,
): RecordEnvelope[] {
  const accepted: RecordEnvelope[] = [];
  if (limit <= 0) return accepted;
  const scope = queryScopeOf({
    collection: sub.collection_path,
    collectionGroup: sub.collection_group === 1,
    recursive: sub.recursive === 1,
  });
  const matches = (candidates: readonly RecordEnvelope[]) =>
    candidates.map((rec) => ctx.deps.hydrateLiveParticipants(rec)).filter((rec) => matchesWhere(rec, filter.where));
  /** Whether `limit` is reached. */
  const take = (records: Iterable<RecordEnvelope>) => {
    for (const rec of records) {
      if (accept(rec)) accepted.push(rec);
      if (accepted.length >= limit) return true;
    }
    return false;
  };

  const ordered = ctx.deps.query.orderedCandidatesSync(scope, filter);
  if (!ordered) {
    take(sortRecords(matches(ctx.deps.query.candidatesSync(scope, filter).candidates), filter.orderBy));
    return accepted;
  }
  for (const batch of ordered.batchesSync(limit)) if (take(matches(batch))) return accepted;
  ordered.assertAllRead();
  return accepted;
}

export function isListAllowed(
  ctx: LiveQueryContext,
  rec: RecordEnvelope,
  auth: AuthContext,
  query: { limit: number; orderBy?: OrderByClause[] },
  onRead?: (depPath: string) => void,
): boolean {
  return ctx.deps.rulesForPath(rec.path).authorize({ method: "list", path: rec.path, auth, resource: rec, query, onRead }).allowed;
}

export function sendOrQueueFrame(
  ctx: LiveQueryContext,
  rateKey: string,
  ws: WebSocket,
  frame: LiveQueryServerFrame,
  minSeq?: number,
  bypassPending = false,
): void {
  const pending = bypassPending ? undefined : ctx.pendingSnapshots.get(rateKey);
  if (!pending) sendWsFrame(ws, frame);
  else if (minSeq === undefined || minSeq > pending.seq) pending.frames.push(frame);
}
