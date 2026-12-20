import {
  DEFAULT_LIVE_QUERY_LIMIT,
  FlamingoError,
  LiveQueryClientFrameSchema,
  MAX_LIVE_QUERY_LIMIT,
  parseCollectionPath,
  toFlamingoError,
  type AuthContext,
  type LiveQueryClientFrame,
  type LiveQueryServerFrame,
  type QueryRequest,
} from "@flamingo/protocol";
import { computeQueryHash, matchesSubtreePrefix } from "@flamingo/core";
import { sendWsFrame, validLiveFilter, type WsAttachment } from "../live-socket-auth.ts";
import { clearLiveSubTrackingSync, recordLiveSubDepsSync, setLiveSubMemberSync } from "./tracking.ts";
import {
  DEFAULT_SUB_MAX_EVENTS_PER_SEC,
  overflowFrame,
  readAccessResyncSeqSync,
  type DispatchChangesFn,
  type LiveQueryContext,
  type LiveQueryPage,
  type PendingSnapshot,
} from "./types.ts";

function flushPendingFrames(ws: WebSocket, frames: LiveQueryServerFrame[]): void {
  if (frames.length > 1) {
    frames.sort((a, b) => {
      const seqA = "seq" in a && typeof a.seq === "number" ? a.seq : Number.MAX_SAFE_INTEGER;
      const seqB = "seq" in b && typeof b.seq === "number" ? b.seq : Number.MAX_SAFE_INTEGER;
      return seqA - seqB;
    });
  }
  for (const queued of frames) sendWsFrame(ws, queued);
}

export function handleUnsubscribeFrame(
  ctx: LiveQueryContext,
  ws: WebSocket,
  attachment: WsAttachment,
  subId: string,
): void {
  ctx.deps.sql.exec("DELETE FROM _live_subscriptions WHERE socket_id = ? AND sub_id = ?", attachment.socketId, subId);
  clearLiveSubTrackingSync(ctx, attachment.socketId, subId);
  ctx.subRateState.delete(`${attachment.socketId}:${subId}`);
  ctx.pendingSnapshots.delete(`${attachment.socketId}:${subId}`);
  sendWsFrame(ws, { op: "unsubscribed", subId });
}

export async function handleSubscribeFrame(
  ctx: LiveQueryContext,
  ws: WebSocket,
  attachment: WsAttachment,
  frame: Extract<LiveQueryClientFrame, { op: "subscribe" }>,
  dispatchChanges: DispatchChangesFn,
): Promise<void> {
  // Omitted includeInitial has historically meant events only on this socket.
  const parsed = LiveQueryClientFrameSchema.safeParse({
    ...frame,
    includeInitial: frame.includeInitial === undefined ? false : frame.includeInitial,
  });
  const range = `1..${MAX_LIVE_QUERY_LIMIT}`;
  const invalid = (message: string, hint: string) => {
    const error = new FlamingoError("INVALID_QUERY", message, { details: { limitRange: range }, hint });
    sendWsFrame(ws, { op: "error", subId: frame.subId, ...error.toEnvelope().error });
  };
  if (!parsed.success || parsed.data.op !== "subscribe") {
    const issue = parsed.error?.issues[0];
    const field = issue?.path.join(".") || "subscription";
    invalid(
      field === "limit" ? `Subscription limit must be an integer in ${range}.` : `Invalid ${field}: ${issue?.message}`,
      `Correct ${field} and subscribe again. Use an integer limit in ${range}, or omit it for ${DEFAULT_LIVE_QUERY_LIMIT}.`,
    );
    return;
  }
  const subscription = parsed.data;
  if (!validLiveFilter(subscription.where)) {
    invalid("Invalid subscription where filter.", "Use supported filter operators and valid nested $and or $or clauses.");
    return;
  }
  const { recursive: isRecursive, collectionGroup: isGroup } = subscription;
  if (isRecursive && isGroup) {
    invalid("Cannot combine recursive and collectionGroup.", "Choose one subscription scope.");
    return;
  }

  const normalizedCol = isRecursive
    ? subscription.collection.replace(/^\/+|\/+$/g, "") || "*"
    : subscription.collection.replace(/^\/+|\/+$/g, "");
  if (!isRecursive) {
    try {
      const collection = parseCollectionPath(normalizedCol);
      if (isGroup && collection.collectionName !== normalizedCol) {
        invalid("Invalid collection group.", "Use a single collection name for a collection group.");
        return;
      }
    } catch (err) {
      const failure = toFlamingoError(err);
      invalid(failure.message, failure.hint);
      return;
    }
  }
  const maxEventsPerSec = subscription.maxEventsPerSecond ?? DEFAULT_SUB_MAX_EVENTS_PER_SEC;

  // A listener is a query: `allow list` must hold for every matching document before it registers.
  const query = {
    collection: normalizedCol,
    collectionGroup: isGroup,
    recursive: isRecursive,
    where: subscription.where,
    orderBy: subscription.orderBy,
    limit: subscription.limit,
  };
  const sendError = (err: unknown) => {
    const flamingoErr = toFlamingoError(err);
    sendWsFrame(ws, { op: "error", subId: subscription.subId, code: flamingoErr.code, message: flamingoErr.message, hint: flamingoErr.hint });
  };
  const wantsSnapshot = Boolean(subscription.includeInitial) && subscription.afterSeq === undefined;
  try {
    const meta = ctx.deps.getMetaOrThrow();
    await ctx.auth.refreshSocketMemberAuth(attachment, meta.databaseId);
    if (wantsSnapshot) await ctx.deps.ensureQuota(meta, 1);
  } catch (err) {
    sendError(err);
    return;
  }

  // From here to registration nothing awaits: the authorization, the snapshot and its `seq`
  // describe one state of the database, and every later change reaches the subscription.
  let auth: AuthContext;
  try {
    auth = ctx.auth.liveAuth(attachment);
  } catch (err) {
    sendError(err);
    return;
  }
  const pageRequest: QueryRequest = { ...query, explain: false };
  let page: LiveQueryPage | null = null;
  let initialMatchedPaths: string[] = [];
  const readDeps = new Set<string>();
  const onRead = (depPath: string) => void readDeps.add(depPath);
  try {
    if (wantsSnapshot) {
      page = ctx.deps.queryPageSync(auth, pageRequest, onRead);
      initialMatchedPaths = page.pageSlice.map((r) => r.path);
    } else {
      initialMatchedPaths = ctx.deps.findAuthorizedQueryMatchesSync(auth, query, onRead).matched.map((r) => r.path);
    }
  } catch (err) {
    sendError(err);
    return;
  }
  const snapshotSeq = ctx.deps.getMetaOrThrow().seq;
  const subKey = `${attachment.socketId}:${subscription.subId}`;

  // Live delivery starts after `after_seq`, the state at registration: the snapshot covers
  // everything up to it, and an `afterSeq` resume replays exactly (afterSeq, after_seq].
  const queryHash = computeQueryHash(normalizedCol, isGroup, subscription.where, isRecursive);
  ctx.deps.sql.exec(
    `INSERT OR REPLACE INTO _live_subscriptions
     (socket_id, sub_id, collection_path, collection_group, recursive, max_events_per_sec, query_hash, filter_json, created_at, after_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    attachment.socketId,
    subscription.subId,
    normalizedCol,
    isGroup ? 1 : 0,
    isRecursive ? 1 : 0,
    maxEventsPerSec,
    ctx.subscriptionQueryHash.encodeText([attachment.socketId, subscription.subId], queryHash),
    ctx.subscriptionFilter.encodeJson([attachment.socketId, subscription.subId], {
      where: subscription.where,
      orderBy: subscription.orderBy,
      limit: subscription.limit,
    }),
    Date.now(),
    snapshotSeq,
  );
  clearLiveSubTrackingSync(ctx, attachment.socketId, subscription.subId);
  recordLiveSubDepsSync(ctx, attachment.socketId, subscription.subId, readDeps);
  ctx.subRateState.delete(subKey);

  if (subscription.afterSeq !== undefined) {
    const accessResyncSeq = readAccessResyncSeqSync(ctx.deps.sql);
    const meta = ctx.deps.getMetaOrThrow();
    if (accessResyncSeq !== null && subscription.afterSeq < accessResyncSeq) {
      ctx.pendingSnapshots.delete(subKey);
      sendWsFrame(ws, { op: "subscribed", subId: subscription.subId, queryHash, seq: snapshotSeq });
      const skipped = Math.max(1, snapshotSeq - subscription.afterSeq);
      sendWsFrame(
        ws,
        overflowFrame(
          subscription.subId,
          snapshotSeq,
          skipped,
          "cursor_unavailable",
          `Security Rules or database roles changed since seq ${subscription.afterSeq}. Re-subscribe with includeInitial: true to resync.`,
        ),
      );
      return;
    }

    if (meta.seq > subscription.afterSeq) {
      const minSeq = ctx.deps.changeLog.minSeqSync();
      if (minSeq === null || subscription.afterSeq < minSeq - 1) {
        ctx.pendingSnapshots.delete(subKey);
        sendWsFrame(ws, { op: "subscribed", subId: subscription.subId, queryHash, seq: snapshotSeq });
        const skipped = meta.seq - subscription.afterSeq;
        sendWsFrame(
          ws,
          overflowFrame(
            subscription.subId,
            meta.seq,
            skipped,
            "backlog_expired",
            `Skipped ${skipped} update(s) since seq ${subscription.afterSeq} because the change log compacted. Re-subscribe with includeInitial: true to resync.`,
          ),
        );
        return;
      }
    }

    // Seed delivered-member tracking at `snapshotSeq` synchronously before awaiting replay so
    // concurrent live writes (`seq > snapshotSeq`) observe exact membership and never get clobbered.
    for (const recPath of initialMatchedPaths) {
      setLiveSubMemberSync(ctx, attachment.socketId, subscription.subId, recPath, true);
    }

    // Buffer concurrent live dispatches (`seq > snapshotSeq`) until replay + `synced` finish
    // so live writes can never overtake replayed changes.
    const pending: PendingSnapshot = { seq: snapshotSeq, frames: [] };
    ctx.pendingSnapshots.set(subKey, pending);
    sendWsFrame(ws, { op: "subscribed", subId: subscription.subId, queryHash, seq: snapshotSeq });

    if (snapshotSeq > subscription.afterSeq) {
      const replayChanges = ctx.deps.changeLog.rangeSync(subscription.afterSeq, snapshotSeq).filter((lr) => {
        const docPath = lr.after?.path ?? lr.before?.path ?? "";
        return isRecursive
          ? matchesSubtreePrefix(normalizedCol, docPath)
          : isGroup
            ? lr.collectionName === normalizedCol
            : lr.collectionPath === normalizedCol;
      });
      if (
        replayChanges.length > 0 &&
        (await dispatchChanges(replayChanges, {
          onlySocketId: attachment.socketId,
          onlySubId: subscription.subId,
          replay: true,
          pendingSnapshot: pending,
        }))
      ) {
        if (ctx.pendingSnapshots.get(subKey) === pending) {
          ctx.pendingSnapshots.delete(subKey);
        }
        return;
      }
    }

    // Superseded (re-subscribed or unsubscribed) while replaying: this resume is obsolete.
    if (ctx.pendingSnapshots.get(subKey) !== pending) return;
    sendWsFrame(ws, { op: "synced", subId: subscription.subId, seq: snapshotSeq });
    flushPendingFrames(ws, pending.frames);
    ctx.pendingSnapshots.delete(subKey);
    return;
  }

  if (wantsSnapshot) {
    for (const recPath of initialMatchedPaths) {
      setLiveSubMemberSync(ctx, attachment.socketId, subscription.subId, recPath, true);
    }
  }
  // A new registration under this subId supersedes any snapshot still being prepared for an older one.
  const pending: PendingSnapshot | null = page ? { seq: snapshotSeq, frames: [] } : null;
  if (pending) ctx.pendingSnapshots.set(subKey, pending);
  else ctx.pendingSnapshots.delete(subKey);
  sendWsFrame(ws, { op: "subscribed", subId: subscription.subId, queryHash, seq: snapshotSeq });

  if (page && pending) {
    try {
      const initial = await ctx.deps.finishQueryPage(auth, pageRequest, page, attachment.origin);
      // Superseded (re-subscribed or unsubscribed) while expanding: this snapshot is obsolete.
      if (ctx.pendingSnapshots.get(subKey) !== pending) return;
      sendWsFrame(ws, {
        op: "snapshot",
        subId: subscription.subId,
        seq: snapshotSeq,
        records: initial.records,
        ...(initial.nextCursor ? { truncated: true } : {}),
      });
      flushPendingFrames(ws, pending.frames);
      ctx.pendingSnapshots.delete(subKey);
    } catch (err) {
      if (ctx.pendingSnapshots.get(subKey) !== pending) return;
      ctx.pendingSnapshots.delete(subKey);
      ctx.deps.sql.exec("DELETE FROM _live_subscriptions WHERE socket_id = ? AND sub_id = ?", attachment.socketId, subscription.subId);
      clearLiveSubTrackingSync(ctx, attachment.socketId, subscription.subId);
      sendError(err);
    }
  }
}
