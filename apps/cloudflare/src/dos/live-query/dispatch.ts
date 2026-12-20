import {
  isCommentsPath,
  RESERVED_APIS_COLLECTION,
  RESERVED_BINDINGS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  toFlamingoError,
  validateLiveQueryLimit,
  type AuthContext,
  type DatabaseChangeArea,
  type LiveQueryEventType,
  type LiveQueryServerFrame,
  type MemberContext,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { classifyMembershipChange, isDatabaseOwner, matchesWhere } from "@flamingo/core";
import { isAuthExpired, sendWsFrame } from "../live-socket-auth.ts";
import {
  isListAllowed,
  isLiveSubMemberSync,
  listCandidateRecordsForSubSync,
  recordLiveSubDepsSync,
  sendOrQueueFrame,
  setLiveSubMemberSync,
} from "./tracking.ts";
import {
  DEFAULT_SUB_MAX_EVENTS_PER_SEC,
  overflowFrame,
  SUB_RATE_WINDOW_MS,
  type BatchOverflowEntry,
  type DepSubRow,
  type DispatchFilter,
  type LiveQueryChange,
  type LiveQueryContext,
  type LiveSocketAttachment,
  type PendingSnapshot,
  type SocketTarget,
  type SubIdentity,
  type SubRow,
  type SubscriptionFilter,
} from "./types.ts";

async function deliverLiveEvent(
  ctx: LiveQueryContext,
  target: SocketTarget,
  sub: SubIdentity,
  subAuth: AuthContext,
  seq: number,
  event: LiveQueryEventType,
  payloadRecord: RecordEnvelope,
  nowMs: number,
  batchOverflow: Map<string, BatchOverflowEntry>,
  extra?: {
    previousRecord?: RecordEnvelope;
    clientMutationId?: string;
    bypassPending?: boolean;
    pendingSnapshot?: PendingSnapshot;
  },
): Promise<boolean> {
  const rateKey = `${sub.socket_id}:${sub.sub_id}`;
  if (extra?.pendingSnapshot && ctx.pendingSnapshots.get(rateKey) !== extra.pendingSnapshot) {
    return false;
  }
  const maxPerSec = Math.max(1, sub.max_events_per_sec || DEFAULT_SUB_MAX_EVENTS_PER_SEC);
  let rate = ctx.subRateState.get(rateKey);
  if (!rate) {
    rate = { windowStartMs: nowMs, sentInWindow: 0, skippedInWindow: 0, reportedSkipped: 0, lastSkippedSeq: 0 };
    ctx.subRateState.set(rateKey, rate);
  } else if (nowMs - rate.windowStartMs >= SUB_RATE_WINDOW_MS) {
    const unreported = rate.skippedInWindow - rate.reportedSkipped;
    if (unreported > 0) {
      sendWsFrame(
        target.ws,
        overflowFrame(
          sub.sub_id,
          rate.lastSkippedSeq,
          unreported,
          "rate_limit",
          `Skipped ${unreported} update(s) because subscription exceeded ${maxPerSec} events/s. Resync required.`,
        ),
      );
    }
    rate.windowStartMs = nowMs;
    rate.sentInWindow = 0;
    rate.skippedInWindow = 0;
    rate.reportedSkipped = 0;
    rate.lastSkippedSeq = 0;
  }

  if (rate.sentInWindow >= maxPerSec) {
    rate.skippedInWindow += 1;
    rate.lastSkippedSeq = seq;
    const existingOv = batchOverflow.get(rateKey);
    if (existingOv) {
      existingOv.skippedInBatch += 1;
      existingOv.lastSeq = seq;
    } else {
      batchOverflow.set(rateKey, { ws: target.ws, subId: sub.sub_id, maxPerSec, skippedInBatch: 1, lastSeq: seq });
    }
    return false;
  }

  const record = await ctx.deps.expandRecordAssets(payloadRecord, subAuth, target.att.origin);
  if (extra?.pendingSnapshot && ctx.pendingSnapshots.get(rateKey) !== extra.pendingSnapshot) {
    return false;
  }
  rate.sentInWindow += 1;
  const eventFrame: LiveQueryServerFrame = {
    op: "event",
    subId: sub.sub_id,
    seq,
    event,
    record,
    ...(event === "update" && extra?.previousRecord ? { previous: extra.previousRecord } : {}),
    ...(extra?.clientMutationId ? { clientMutationId: extra.clientMutationId } : {}),
  };
  sendOrQueueFrame(ctx, rateKey, target.ws, eventFrame, seq, Boolean(extra?.bypassPending));
  ctx.deps.chargeUsageSync(subAuth, "rt.event", 1);
  return true;
}

async function reevaluateDepSubs(
  ctx: LiveQueryContext,
  change: LiveQueryChange,
  targetPath: string,
  filter: DispatchFilter | undefined,
  socketById: ReadonlyMap<string, SocketTarget>,
  memberByUid: ReadonlyMap<string, MemberContext | null>,
  databaseId: string,
  nowMs: number,
  batchOverflow: Map<string, BatchOverflowEntry>,
): Promise<void> {
  const depSubs = ctx.deps.sql
    .exec<DepSubRow>(
      `SELECT s.socket_id, s.sub_id, s.collection_path, s.collection_group, s.recursive,
              s.max_events_per_sec, s.filter_json, s.after_seq
       FROM _live_sub_deps d
       INNER JOIN _live_subscriptions s ON s.socket_id = d.socket_id AND s.sub_id = d.sub_id
       WHERE d.dep_path = ?`,
      targetPath,
    )
    .toArray();

  for (const depSub of depSubs) {
    if (filter?.onlySocketId && depSub.socket_id !== filter.onlySocketId) continue;
    if (filter?.onlySubId && depSub.sub_id !== filter.onlySubId) continue;
    if (change.seq <= depSub.after_seq) continue;

    const target = socketById.get(depSub.socket_id);
    if (!target) continue;
    const subAuth = ctx.auth.resolveDispatchAuth(target, memberByUid, databaseId, nowMs);
    if (!subAuth) continue;

    const parsed = ctx.subscriptionFilter.decodeJson<SubscriptionFilter>([depSub.socket_id, depSub.sub_id], depSub.filter_json) ?? {};
    const query = { limit: validateLiveQueryLimit(parsed.limit), orderBy: parsed.orderBy };
    const newDeps = new Set<string>();
    const onRead = (depPath: string) => void newDeps.add(depPath);

    const memberPaths = new Set(
      ctx.deps.sql
        .exec<{ record_path: string }>("SELECT record_path FROM _live_sub_members WHERE socket_id = ? AND sub_id = ?", depSub.socket_id, depSub.sub_id)
        .toArray()
        .map((r) => r.record_path),
    );

    // 1) Check already-delivered records: emit `leave` for any that are no longer readable.
    for (const recPath of memberPaths) {
      if (recPath === targetPath) continue;
      const rec = ctx.deps.getRecordSync(recPath);
      if (!rec) {
        setLiveSubMemberSync(ctx, depSub.socket_id, depSub.sub_id, recPath, false);
        memberPaths.delete(recPath);
        continue;
      }
      if (!isListAllowed(ctx, rec, subAuth, query, onRead)) {
        const delivered = await deliverLiveEvent(ctx, target, depSub, subAuth, change.seq, "leave", rec, nowMs, batchOverflow, {
          clientMutationId: change.clientMutationId,
        });
        if (delivered) {
          setLiveSubMemberSync(ctx, depSub.socket_id, depSub.sub_id, recPath, false);
          memberPaths.delete(recPath);
        }
      }
    }

    // 2) Check scope records not yet delivered: emit `enter` for any that just became readable.
    let candidates: RecordEnvelope[];
    try {
      candidates = listCandidateRecordsForSubSync(ctx, depSub, parsed);
    } catch (err) {
      const failure = toFlamingoError(err);
      if (failure.code !== "SCAN_LIMIT_EXCEEDED" && failure.code !== "INDEX_REBUILDING") throw err;
      // This dependency change cannot be replayed from the change log alone.
      sendOrQueueFrame(
        ctx,
        `${depSub.socket_id}:${depSub.sub_id}`,
        target.ws,
        overflowFrame(depSub.sub_id, change.seq, 1, "backlog_expired", `${failure.message} Re-subscribe with includeInitial: true to resync.`),
      );
      continue;
    }
    for (const rec of candidates) {
      if (memberPaths.size >= query.limit) break;
      if (rec.path === targetPath || memberPaths.has(rec.path)) continue;
      if (!isListAllowed(ctx, rec, subAuth, query, onRead)) continue;
      const delivered = await deliverLiveEvent(ctx, target, depSub, subAuth, change.seq, "enter", rec, nowMs, batchOverflow, {
        clientMutationId: change.clientMutationId,
      });
      if (delivered) {
        setLiveSubMemberSync(ctx, depSub.socket_id, depSub.sub_id, rec.path, true);
        memberPaths.add(rec.path);
      }
    }

    if (newDeps.size > 0) recordLiveSubDepsSync(ctx, depSub.socket_id, depSub.sub_id, newDeps);
  }
}

function queryMatchingSubsSync(
  ctx: LiveQueryContext,
  change: LiveQueryChange,
  targetPath: string,
  filter: DispatchFilter | undefined,
  socketById: Map<string, SocketTarget>,
): SubRow[] {
  const { collectionPath, collectionName, seq } = change;
  return ctx.deps.sql
    .exec<SubRow>(
      `SELECT socket_id, sub_id, max_events_per_sec, query_hash, filter_json, after_seq
       FROM _live_subscriptions
       WHERE (recursive = 0 AND collection_group = 0 AND collection_path = ?)
          OR (recursive = 0 AND collection_group = 1 AND collection_path = ?)
          OR (recursive = 1 AND (collection_path = '*' OR ? = collection_path
              OR substr(?, 1, length(collection_path) + 1) = collection_path || '/'))`,
      collectionPath,
      collectionName,
      targetPath,
      targetPath,
    )
    .toArray()
    .filter((sub) => {
      if (filter?.onlySocketId && sub.socket_id !== filter.onlySocketId) return false;
      if (filter?.onlySubId && sub.sub_id !== filter.onlySubId) return false;
      if (!filter?.replay && seq <= sub.after_seq) return false;
      return socketById.has(sub.socket_id);
    });
}

function recordResyncOverflow(
  resyncOverflow: Map<string, { ws: WebSocket; subId: string; lastSeq: number; skippedInBatch: number }>,
  ws: WebSocket,
  socketId: string,
  subId: string,
  seq: number,
): void {
  const rateKey = `${socketId}:${subId}`;
  const existing = resyncOverflow.get(rateKey);
  if (existing) {
    existing.skippedInBatch += 1;
    existing.lastSeq = Math.max(existing.lastSeq, seq);
  } else {
    resyncOverflow.set(rateKey, { ws, subId, lastSeq: seq, skippedInBatch: 1 });
  }
}

export async function dispatchChangesNow(
  ctx: LiveQueryContext,
  changes: readonly LiveQueryChange[],
  filter?: DispatchFilter,
): Promise<boolean> {
  if (changes.length === 0) return false;
  const liveSockets = ctx.deps.getWebSockets();
  const hasWaiters = !filter?.replay && ctx.watch.hasWaiters;
  if (liveSockets.length === 0 && !hasWaiters) return false;

  if (hasWaiters) await ctx.watch.notifyWaiters(changes);
  if (liveSockets.length === 0) return false;

  const nowDispatchMs = Date.now();
  const socketById = new Map<string, SocketTarget>();
  for (const ws of liveSockets) {
    const att = ws.deserializeAttachment() as LiveSocketAttachment | null;
    if (!att) continue;
    if (att.pendingAuth) {
      if (typeof att.authDeadlineMs === "number" && att.authDeadlineMs <= nowDispatchMs) {
        try {
          ws.close(1008, "Authentication timeout");
        } catch {
          // already closed
        }
      }
      continue;
    }
    socketById.set(att.socketId, { ws, att });
  }

  const matchedSocketIds = new Set<string>();
  const preparedChanges: Array<{ change: LiveQueryChange; targetPath: string }> = [];

  for (const change of changes) {
    const { seq, before, after } = change;
    const targetPath = after?.path ?? before?.path ?? "";

    // Pre-pass collects only socket IDs that match this batch so presence-only sockets trigger
    // zero MemberDO/OrgDO RPCs. Actual `_live_subscriptions` rows are re-queried fresh after
    // awaiting `fetchMembersByUid` so unsubscribes/resubscribes during the RPC are respected.
    const subs = queryMatchingSubsSync(ctx, change, targetPath, filter, socketById);
    for (const sub of subs) {
      matchedSocketIds.add(sub.socket_id);
    }

    if (!filter?.replay && targetPath) {
      const depSockets = ctx.deps.sql
        .exec<{ socket_id: string; sub_id: string; after_seq: number }>(
          `SELECT s.socket_id, s.sub_id, s.after_seq
           FROM _live_sub_deps d
           INNER JOIN _live_subscriptions s ON s.socket_id = d.socket_id AND s.sub_id = d.sub_id
           WHERE d.dep_path = ?`,
          targetPath,
        )
        .toArray();
      for (const dep of depSockets) {
        if (filter?.onlySocketId && dep.socket_id !== filter.onlySocketId) continue;
        if (filter?.onlySubId && dep.sub_id !== filter.onlySubId) continue;
        if (seq <= dep.after_seq) continue;
        if (!socketById.has(dep.socket_id)) continue;
        matchedSocketIds.add(dep.socket_id);
      }
    }

    preparedChanges.push({ change, targetPath });
  }

  // Track overflow notifications to emit once per subscription at the end of a batch
  const batchOverflow = new Map<string, BatchOverflowEntry>();
  const resyncOverflow = new Map<string, { ws: WebSocket; subId: string; lastSeq: number; skippedInBatch: number }>();

  if (matchedSocketIds.size > 0) {
    const memberLookups = new Map<string, { orgId: string; uid: string }>();
    for (const socketId of matchedSocketIds) {
      const target = socketById.get(socketId);
      if (!target) continue;
      const raw = ctx.auth.socketAuth(target.att);
      const lookupUid = raw ? ctx.auth.memberLookupUid(raw) : null;
      if (raw && lookupUid && !memberLookups.has(lookupUid)) {
        memberLookups.set(lookupUid, { orgId: raw.orgId, uid: lookupUid });
      }
    }

    const databaseId = ctx.deps.getMetaSync()?.databaseId ?? "";
    const memberByUid = await ctx.auth.fetchMembersByUid(memberLookups);
    const nowMs = Date.now();

    for (const { change, targetPath } of preparedChanges) {
      const { seq, before, after } = change;
      const subs = queryMatchingSubsSync(ctx, change, targetPath, filter, socketById);

      // Deduplicate `where` matching once per unique queryHash (it covers collection + where only).
      const filterByQueryHash = new Map<string, { matchedBefore: boolean; matchedAfter: boolean }>();

      for (const sub of subs) {
        const target = socketById.get(sub.socket_id);
        if (!target) continue;

        const subKey = [sub.socket_id, sub.sub_id];
        const parsed = ctx.subscriptionFilter.decodeJson<SubscriptionFilter>(subKey, sub.filter_json) ?? {};
        const queryHash = ctx.subscriptionQueryHash.decodeText(subKey, sub.query_hash)!;
        let subFilter = filterByQueryHash.get(queryHash);
        if (!subFilter) {
          subFilter = {
            matchedBefore: before !== null && matchesWhere(before, parsed.where),
            matchedAfter: after !== null && matchesWhere(after, parsed.where),
          };
          filterByQueryHash.set(queryHash, subFilter);
        }
        const wasMember = !filter?.replay && isLiveSubMemberSync(ctx, sub.socket_id, sub.sub_id, targetPath);
        if (!wasMember && !subFilter.matchedBefore && !subFilter.matchedAfter) continue;

        const rawSubAuth = ctx.auth.socketAuth(target.att);
        const lookupUid = rawSubAuth ? ctx.auth.memberLookupUid(rawSubAuth) : null;
        if (rawSubAuth && lookupUid && !memberByUid.has(lookupUid)) {
          // Transient MemberDO/OrgDO lookup failure: fail closed AND signal resync so the client does not stay stale.
          recordResyncOverflow(resyncOverflow, target.ws, sub.socket_id, sub.sub_id, seq);
          continue;
        }

        const subAuth = ctx.auth.resolveDispatchAuth(target, memberByUid, databaseId, nowMs);
        if (!subAuth) continue;

        try {
          // A document belongs to a listener only while it matches the filter AND satisfies `allow list`
          // for that subscriber (with its own `request.query`); losing either makes it `leave`
          // without revealing the new contents.
          const query = { limit: validateLiveQueryLimit(parsed.limit), orderBy: parsed.orderBy };
          const depPaths = new Set<string>();
          const onRead = (depPath: string) => void depPaths.add(depPath);
          const readable = (rec: RecordEnvelope) =>
            // The active rules as of this event (a rules change can land while earlier events expand).
            isListAllowed(ctx, rec, subAuth, query, onRead);
          const inBefore = before !== null && (wasMember || (subFilter.matchedBefore && readable(before)));
          const inAfter = after !== null && subFilter.matchedAfter && readable(after);
          if (depPaths.size > 0) recordLiveSubDepsSync(ctx, sub.socket_id, sub.sub_id, depPaths);
          const event = classifyMembershipChange(before, after, inBefore, inAfter);
          if (!event) continue;

          const delivered = await deliverLiveEvent(ctx, target, sub, subAuth, seq, event, inAfter ? after! : before!, nowMs, batchOverflow, {
            previousRecord: event === "update" ? before! : undefined,
            clientMutationId: change.clientMutationId,
            bypassPending: Boolean(filter?.replay),
            pendingSnapshot: filter?.pendingSnapshot,
          });
          if (delivered && !filter?.replay) {
            if (event === "create" || event === "enter") setLiveSubMemberSync(ctx, sub.socket_id, sub.sub_id, targetPath, true);
            else if (event === "delete" || event === "leave") setLiveSubMemberSync(ctx, sub.socket_id, sub.sub_id, targetPath, false);
          }
        } catch (err) {
          console.error(`LiveQuery delivery failed for ${sub.socket_id}:${sub.sub_id}; signaling resync.`, err);
          recordResyncOverflow(resyncOverflow, target.ws, sub.socket_id, sub.sub_id, seq);
        }
      }

      // Re-evaluate any subscription whose Security Rules called get()/exists() on `targetPath`
      // so related-record changes (e.g. removing or adding a room membership doc) emit `leave`/`enter`.
      if (!filter?.replay && targetPath) {
        await reevaluateDepSubs(ctx, change, targetPath, filter, socketById, memberByUid, databaseId, nowMs, batchOverflow);
      }
    }
  }

  // Emit one consolidated overflow frame per overflowed subscription for this dispatch wave
  const bypassPending = Boolean(filter?.replay);
  for (const [rateKey, ov] of batchOverflow.entries()) {
    if (filter?.pendingSnapshot && ctx.pendingSnapshots.get(rateKey) !== filter.pendingSnapshot) continue;
    const rate = ctx.subRateState.get(rateKey);
    if (rate) rate.reportedSkipped += ov.skippedInBatch;
    sendOrQueueFrame(
      ctx,
      rateKey,
      ov.ws,
      overflowFrame(
        ov.subId,
        ov.lastSeq,
        ov.skippedInBatch,
        "rate_limit",
        `Skipped ${ov.skippedInBatch} update(s) because subscription exceeded ${ov.maxPerSec} events/s. Re-subscribe with includeInitial: true to resync.`,
      ),
      undefined,
      bypassPending,
    );
  }
  for (const [rateKey, ov] of resyncOverflow.entries()) {
    if (batchOverflow.has(rateKey)) continue;
    if (filter?.pendingSnapshot && ctx.pendingSnapshots.get(rateKey) !== filter.pendingSnapshot) continue;
    sendOrQueueFrame(
      ctx,
      rateKey,
      ov.ws,
      overflowFrame(
        ov.subId,
        ov.lastSeq,
        ov.skippedInBatch,
        "backlog_expired",
        `Skipped ${ov.skippedInBatch} update(s) due to a transient dispatch error. Re-subscribe with includeInitial: true to resync.`,
      ),
      undefined,
      bypassPending,
    );
  }

  if (!filter?.replay) {
    const areas = classifyChangeAreas(changes);
    if (areas.length > 0) {
      let maxSeq = 0;
      for (const ch of changes) {
        if (ch.seq > maxSeq) maxSeq = ch.seq;
      }
      broadcastInvalidationNow(ctx, areas, maxSeq);
    }
  }

  return batchOverflow.size > 0 || resyncOverflow.size > 0;
}

export function classifyChangeAreas(changes: readonly LiveQueryChange[]): DatabaseChangeArea[] {
  const areas = new Set<DatabaseChangeArea>();
  for (const ch of changes) {
    if (ch.collectionPath === RESERVED_PAGES_COLLECTION) {
      areas.add("pages");
      areas.add("meta");
      areas.add("audit");
    } else if (ch.collectionPath === RESERVED_BINDINGS_COLLECTION) {
      areas.add("bindings");
      areas.add("meta");
      areas.add("audit");
    } else if (isCommentsPath(ch.collectionPath)) {
      areas.add("comments");
      areas.add("meta");
    } else if (ch.collectionPath === RESERVED_APIS_COLLECTION) {
      areas.add("records");
      areas.add("meta");
      areas.add("audit");
    } else if (ch.before === null || ch.after === null) {
      areas.add("records");
      areas.add("meta");
    }
  }
  return [...areas];
}

/**
 * Push a control-plane `{ op: "invalidate", areas, seq }` frame ONLY to authenticated
 * console/inspector sockets (`mode === "inspector"`). Hosted-site viewers (`mode === "site"`),
 * shared views, guests, simulations, and expired/revoked sockets never receive these frames.
 */
export function broadcastInvalidationNow(
  ctx: LiveQueryContext,
  areas: readonly DatabaseChangeArea[],
  seq?: number,
): void {
  if (areas.length === 0) return;
  const uniqueAreas = [...new Set(areas)];
  if (uniqueAreas.length === 0) return;

  const liveSockets = ctx.deps.getWebSockets();
  if (liveSockets.length === 0) return;

  const currentSeq = seq ?? ctx.deps.getMetaSync()?.seq ?? 0;
  const payload = JSON.stringify({
    op: "invalidate",
    areas: uniqueAreas,
    seq: currentSeq,
  } satisfies LiveQueryServerFrame);
  const nowMs = Date.now();

  for (const ws of liveSockets) {
    if (typeof ws.readyState === "number" && ws.readyState !== 1) continue;
    const att = ws.deserializeAttachment() as LiveSocketAttachment | null;
    if (!att || att.pendingAuth || att.mode !== "inspector" || att.view) continue;
    if (att.authExpiredNotified || att.grantRevokedNotified) continue;
    const raw = ctx.auth.socketAuth(att);
    if (!raw) continue;
    if (raw.isGuest || raw.member?.isGuest || raw.roleSimulation || raw.temporary || raw.enforceRules) continue;
    if (isAuthExpired(raw, nowMs)) continue;
    let hydrated: AuthContext;
    try {
      hydrated = ctx.deps.hydrateAuth(raw);
    } catch {
      continue;
    }
    if (!isDatabaseOwner(hydrated)) continue;
    try {
      ws.send(payload);
    } catch {
      // Dead/closing socket must never interrupt broadcasts to other sockets.
    }
  }
}
