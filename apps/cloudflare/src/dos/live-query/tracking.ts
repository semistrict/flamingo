import {
  orderedRecords,
  queryOrder,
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

/** Use the same index, scan budgets and ordering as the initial snapshot. */
export function listCandidateRecordsForSubSync(
  ctx: LiveQueryContext,
  sub: Pick<DepSubRow, "collection_path" | "collection_group" | "recursive">,
  filter: Pick<QueryRequest, "where" | "orderBy">,
): RecordEnvelope[] {
  const scope = queryScopeOf({
    collection: sub.collection_path,
    collectionGroup: sub.collection_group === 1,
    recursive: sub.recursive === 1,
  });
  const { candidates } = ctx.deps.query.candidatesSync(scope, filter);
  const matched = candidates
    .map((rec) => ctx.deps.hydrateLiveParticipants(rec))
    .filter((rec) => matchesWhere(rec, filter.where));
  return orderedRecords(matched, queryOrder(filter)).map(({ record }) => record);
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
