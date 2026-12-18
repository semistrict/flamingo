import {
  FlamingoError,
  validateLiveQueryLimit,
  type AuthContext,
  type LiveQueryEventType,
  type OrderByClause,
  type QueryRequest,
  type QueryWhere,
  type RecordEnvelope,
  type RecordsWatchEvent,
  type RecordsWatchRequest,
  type RecordsWatchResponse,
  type RecordsWatchStopReason,
} from "@flamingo/protocol";
import { classifyMembershipChange, matchesSubtreePrefix, matchesWhere } from "@flamingo/core";
import type { DatabaseLiveQueryDependencies, LiveQueryChange } from "./database-live-query.ts";
import { isAuthExpired, type LiveSocketAuth } from "./live-socket-auth.ts";

/** An in-flight long-poll `watchRecords` call waiting on matching live mutations. */
export interface LongPollWaiter {
  auth: AuthContext;
  collection: string;
  collectionGroup: boolean;
  recursive: boolean;
  where?: QueryWhere;
  orderBy?: OrderByClause[];
  limit: number;
  afterSeq: number;
  lastSeq: number;
  eventsFilter: Set<LiveQueryEventType> | null;
  returnOnFirst: boolean;
  remainingMaxEvents: number;
  events: RecordsWatchEvent[];
  resolved: boolean;
  resolve: (reason: RecordsWatchStopReason) => void;
}

export type LiveWatchDependencies = Pick<
  DatabaseLiveQueryDependencies,
  | "changeLog"
  | "getMetaSync"
  | "getMetaOrThrow"
  | "assertOrg"
  | "assertNotImportingSync"
  | "hydrateAuth"
  | "ensureExtensionLoaded"
  | "ensureQuota"
  | "chargeUsageSync"
  | "rules"
  | "rulesForPath"
  | "expandRecordAssets"
  | "queryPageSync"
  | "finishQueryPage"
  | "findAuthorizedQueryMatchesSync"
> & {
  socketAuth: Pick<LiveSocketAuth, "memberLookupUid" | "applyFreshMember" | "fetchMembersByUid">;
};

interface RawWatchEvent {
  seq: number;
  event: LiveQueryEventType;
  target: RecordEnvelope;
  previous?: RecordEnvelope;
}

/**
 * Long-poll `watchRecords` engine (MCP & RPC): initial snapshot, gapless `_change_log` replay,
 * zero-gap waiter registration before async asset expansion, and live waiter notification.
 */
export class LiveWatch {
  private readonly waiters = new Set<LongPollWaiter>();

  constructor(private readonly deps: LiveWatchDependencies) {}

  get hasWaiters(): boolean {
    return this.waiters.size > 0;
  }

  /** Resolve and detach every in-flight long-poll waiter (e.g. on database purge or rollback). */
  resolveAll(reason: RecordsWatchStopReason): void {
    for (const waiter of [...this.waiters]) {
      waiter.resolve(reason);
    }
  }

  /**
   * Long-poll a collection, collection-group, or recursive subtree inside `DatabaseDO` for up
   * to `timeoutMs` (capped at 30s). Supports gapless `afterSeq` replay, `returnOnFirst`
   * immediate return, and full per-record Security Rules enforcement.
   */
  async watchRecords(auth: AuthContext, req: RecordsWatchRequest): Promise<RecordsWatchResponse> {
    const isRecursive = Boolean(req.recursive);
    const isGroup = Boolean(req.collectionGroup);
    if (isRecursive && isGroup) {
      throw new FlamingoError("INVALID_QUERY", "Cannot combine 'recursive: true' and 'collectionGroup: true' in watch.");
    }

    const normalizedCol = isRecursive
      ? req.collection.replace(/^\/+|\/+$/g, "") || "*"
      : req.collection.replace(/^\/+|\/+$/g, "");
    if (!normalizedCol) {
      throw new FlamingoError("INVALID_QUERY", "Provide a collection path (or '*' with recursive: true).");
    }

    const limit = validateLiveQueryLimit(req.limit);
    const timeoutMs = Math.min(Math.max(req.timeoutMs ?? 15_000, 0), 30_000);
    const returnOnFirst = req.returnOnFirst ?? true;
    const maxEvents = Math.min(Math.max(req.maxEvents ?? 50, 1), 100);
    const eventsFilter = req.events && req.events.length > 0 ? new Set<LiveQueryEventType>(req.events) : null;
    const wantsSnapshot = req.afterSeq === undefined ? (req.includeInitial ?? true) : false;

    const meta = this.deps.assertOrg(auth);
    this.deps.assertNotImportingSync(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    await this.deps.ensureExtensionLoaded(meta, normalizedCol);
    if (wantsSnapshot) {
      await this.deps.ensureQuota(meta, 1);
    }

    // Synchronous authorization, snapshot, and replay capture (zero awaits before waiter registration).
    const query = {
      collection: normalizedCol,
      collectionGroup: isGroup,
      recursive: isRecursive,
      where: req.where,
      orderBy: req.orderBy,
      limit,
    };
    const pageRequest: QueryRequest = { ...query, explain: false };
    const page = wantsSnapshot ? this.deps.queryPageSync(hydrated, pageRequest) : null;
    if (!wantsSnapshot) {
      this.deps.findAuthorizedQueryMatchesSync(hydrated, query);
    }
    const snapshotSeq = this.deps.getMetaOrThrow().seq;

    const replayedRaw: RawWatchEvent[] = [];
    let lastSeq = snapshotSeq;

    if (req.afterSeq !== undefined && snapshotSeq > req.afterSeq) {
      const minSeq = this.deps.changeLog.minSeqSync();
      if (minSeq === null || req.afterSeq < minSeq - 1) {
        const skipped = snapshotSeq - req.afterSeq;
        return {
          collection: normalizedCol,
          recursive: isRecursive,
          collectionGroup: isGroup,
          lastSeq: snapshotSeq,
          snapshot: null,
          events: [],
          overflow: {
            seq: snapshotSeq,
            skipped,
            reason: "backlog_expired",
            code: "SUBSCRIPTION_OVERFLOW",
            message: `Skipped ${skipped} update(s) since seq ${req.afterSeq} because the change log compacted. Re-watch with includeInitial: true to resync.`,
            resyncRequired: true,
          },
          timedOut: false,
          reason: "overflow",
        };
      }

      const changes = this.deps.changeLog.rangeSync(req.afterSeq, snapshotSeq);
      const rules = this.deps.rules();
      const ruleQuery = { limit, orderBy: req.orderBy };
      const readable = (rec: RecordEnvelope) =>
        rules.authorize({ method: "list", path: rec.path, auth: hydrated, resource: rec, query: ruleQuery }).allowed;

      for (const lr of changes) {
        const { before, after } = lr;
        const docPath = after?.path ?? before?.path ?? "";
        const matchesScope = isRecursive
          ? matchesSubtreePrefix(normalizedCol, docPath)
          : isGroup
            ? lr.collectionName === normalizedCol
            : lr.collectionPath === normalizedCol;
        if (!matchesScope) continue;
        const matchedBefore = before !== null && matchesWhere(before, req.where);
        const matchedAfter = after !== null && matchesWhere(after, req.where);
        if (!matchedBefore && !matchedAfter) continue;
        const inBefore = matchedBefore && readable(before!);
        const inAfter = matchedAfter && readable(after!);
        const event = classifyMembershipChange(before, after, inBefore, inAfter);
        if (!event) continue;
        if (eventsFilter && !eventsFilter.has(event)) continue;
        replayedRaw.push({
          seq: lr.seq,
          event,
          target: inAfter ? after! : before!,
          ...(event === "update" ? { previous: before! } : {}),
        });
        lastSeq = lr.seq;
        if (returnOnFirst || replayedRaw.length >= maxEvents) break;
      }
    }

    const expandRawEvents = async (rawEvents: readonly RawWatchEvent[]): Promise<RecordsWatchEvent[]> => {
      const out: RecordsWatchEvent[] = [];
      for (const item of rawEvents) {
        const record = await this.deps.expandRecordAssets(item.target, hydrated);
        this.deps.chargeUsageSync(hydrated, "rt.event", 1);
        out.push({
          seq: item.seq,
          event: item.event,
          record,
          ...(item.previous ? { previous: item.previous } : {}),
        });
      }
      return out;
    };

    // Fast path 1: replayed events already satisfy returnOnFirst or maxEvents.
    if (replayedRaw.length > 0 && (returnOnFirst || replayedRaw.length >= maxEvents)) {
      const events = await expandRawEvents(replayedRaw);
      return {
        collection: normalizedCol,
        recursive: isRecursive,
        collectionGroup: isGroup,
        lastSeq,
        snapshot: null,
        events,
        overflow: null,
        timedOut: false,
        reason: returnOnFirst ? "event" : "max_events",
      };
    }

    // Fast path 2: initial snapshot has matching records and caller wants immediate return on data.
    if (page !== null && page.pageSlice.length > 0 && returnOnFirst && !eventsFilter) {
      const initial = await this.deps.finishQueryPage(hydrated, pageRequest, page);
      return {
        collection: normalizedCol,
        recursive: isRecursive,
        collectionGroup: isGroup,
        lastSeq: snapshotSeq,
        snapshot: {
          seq: snapshotSeq,
          records: initial.records,
          ...(initial.nextCursor ? { truncated: true } : {}),
        },
        events: [],
        overflow: null,
        timedOut: false,
        reason: "snapshot",
      };
    }

    // Fast path 3: timeoutMs === 0 (non-blocking check).
    if (timeoutMs === 0) {
      const snapshot = page
        ? this.deps.finishQueryPage(hydrated, pageRequest, page).then((initial) => ({
            seq: snapshotSeq,
            records: initial.records,
            ...(initial.nextCursor ? { truncated: true } : {}),
          }))
        : Promise.resolve(null);
      const [resolvedSnapshot, events] = await Promise.all([snapshot, expandRawEvents(replayedRaw)]);
      return {
        collection: normalizedCol,
        recursive: isRecursive,
        collectionGroup: isGroup,
        lastSeq: Math.max(snapshotSeq, lastSeq),
        snapshot: resolvedSnapshot,
        events,
        overflow: null,
        timedOut: true,
        reason: "timeout",
      };
    }

    // Register long-poll waiter BEFORE awaiting snapshot/replay expansion so zero writes are missed.
    let resolveWait!: (reason: RecordsWatchStopReason) => void;
    const waitPromise = new Promise<RecordsWatchStopReason>((resolve) => {
      resolveWait = resolve;
    });

    const waiter: LongPollWaiter = {
      auth: hydrated,
      collection: normalizedCol,
      collectionGroup: isGroup,
      recursive: isRecursive,
      where: req.where,
      orderBy: req.orderBy,
      limit,
      afterSeq: snapshotSeq,
      lastSeq: Math.max(snapshotSeq, lastSeq),
      eventsFilter,
      returnOnFirst,
      remainingMaxEvents: Math.max(1, maxEvents - replayedRaw.length),
      events: [],
      resolved: false,
      resolve: (reason) => {
        if (waiter.resolved) return;
        waiter.resolved = true;
        this.waiters.delete(waiter);
        resolveWait(reason);
      },
    };
    this.waiters.add(waiter);

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      timer = setTimeout(() => waiter.resolve("timeout"), timeoutMs);
      const resolvedSnapshot = page
        ? await this.deps.finishQueryPage(hydrated, pageRequest, page).then((initial) => ({
            seq: snapshotSeq,
            records: initial.records,
            ...(initial.nextCursor ? { truncated: true } : {}),
          }))
        : null;
      const replayedEvents = replayedRaw.length > 0 ? await expandRawEvents(replayedRaw) : [];

      const reason = await waitPromise;
      const allEvents = [...replayedEvents, ...waiter.events];
      return {
        collection: normalizedCol,
        recursive: isRecursive,
        collectionGroup: isGroup,
        lastSeq: waiter.lastSeq,
        snapshot: resolvedSnapshot,
        events: allEvents,
        overflow: null,
        timedOut: reason === "timeout",
        reason,
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      waiter.resolved = true;
      this.waiters.delete(waiter);
    }
  }

  /** Deliver matching committed changes to active long-poll waiters with fresh MemberDO auth checks. */
  async notifyWaiters(changes: readonly LiveQueryChange[]): Promise<void> {
    if (this.waiters.size === 0) return;
    const waiters = [...this.waiters];
    const dbMeta = this.deps.getMetaSync();
    const databaseId = dbMeta?.databaseId ?? "";
    const memberLookups = new Map<string, { orgId: string; uid: string }>();
    for (const waiter of waiters) {
      if (waiter.resolved) continue;
      const lookupUid = this.deps.socketAuth.memberLookupUid(waiter.auth);
      if (lookupUid && !memberLookups.has(lookupUid)) {
        memberLookups.set(lookupUid, { orgId: waiter.auth.orgId, uid: lookupUid });
      }
    }
    const memberByUid = await this.deps.socketAuth.fetchMembersByUid(memberLookups);
    const nowMs = Date.now();

    for (const change of changes) {
      const { collectionPath, collectionName, seq, before, after } = change;
      const targetPath = after?.path ?? before?.path ?? "";

      for (const waiter of waiters) {
        if (waiter.resolved) continue;
        if (seq <= waiter.afterSeq) continue;

        if (isAuthExpired(waiter.auth, nowMs)) {
          waiter.resolve("timeout");
          continue;
        }
        const lookupUid = this.deps.socketAuth.memberLookupUid(waiter.auth);
        const refreshed = this.deps.socketAuth.applyFreshMember(
          waiter.auth,
          lookupUid ? (memberByUid.get(lookupUid) ?? null) : null,
          databaseId,
        );
        if (!refreshed.ok) {
          waiter.resolve("timeout");
          continue;
        }
        const liveWaiterAuth = this.deps.hydrateAuth(refreshed.auth);
        waiter.auth = liveWaiterAuth;

        const matchesScope = waiter.recursive
          ? matchesSubtreePrefix(waiter.collection, targetPath)
          : waiter.collectionGroup
            ? collectionName === waiter.collection
            : collectionPath === waiter.collection;
        if (!matchesScope) continue;

        const matchedBefore = before !== null && matchesWhere(before, waiter.where);
        const matchedAfter = after !== null && matchesWhere(after, waiter.where);
        if (!matchedBefore && !matchedAfter) continue;

        const ruleQuery = { limit: waiter.limit, orderBy: waiter.orderBy };
        const readable = (rec: RecordEnvelope) =>
          this.deps.rulesForPath(rec.path).authorize({
            method: "list",
            path: rec.path,
            auth: waiter.auth,
            resource: rec,
            query: ruleQuery,
          }).allowed;
        const inBefore = matchedBefore && readable(before!);
        const inAfter = matchedAfter && readable(after!);
        const event = classifyMembershipChange(before, after, inBefore, inAfter);
        if (!event) continue;

        waiter.lastSeq = Math.max(waiter.lastSeq, seq);
        if (waiter.eventsFilter && !waiter.eventsFilter.has(event)) continue;

        const record = await this.deps.expandRecordAssets(inAfter ? after! : before!, waiter.auth);
        if (waiter.resolved) continue;

        this.deps.chargeUsageSync(waiter.auth, "rt.event", 1);
        waiter.events.push({
          seq,
          event,
          record,
          ...(event === "update" ? { previous: before! } : {}),
        });

        if (waiter.returnOnFirst) {
          waiter.resolve("event");
        } else if (waiter.events.length >= waiter.remainingMaxEvents) {
          waiter.resolve("max_events");
        }
      }
    }
  }
}
