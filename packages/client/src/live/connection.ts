import { FlamingoError, isErrorCode, type LiveQueryServerFrame, type RecordEnvelope } from "@flamingo/protocol";
import type { FlamingoCacheStorage } from "../cache.ts";
import type { MutationLedger } from "../mutations.ts";
import type { CachedQuerySnapshot, LiveQueryRuntime, LiveQueryStatus } from "./types.ts";

export const CACHE_PREFIX = "lq:v1:";
const CACHE_PERSIST_DEBOUNCE_MS = 120;

let nextLiveSubSeq = 0;

export function makeSubId(): string {
  nextLiveSubSeq += 1;
  return `live_${Date.now().toString(36)}_${nextLiveSubSeq.toString(36)}`;
}

export function parseCachedSnapshot(raw: string | null): CachedQuerySnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedQuerySnapshot>;
    if (
      parsed &&
      parsed.v === 1 &&
      typeof parsed.seq === "number" &&
      parsed.seq > 0 &&
      Array.isArray(parsed.records)
    ) {
      return {
        v: 1,
        seq: parsed.seq,
        truncated: Boolean(parsed.truncated),
        records: parsed.records as RecordEnvelope[],
      };
    }
  } catch {
    // Ignore corrupted cache entries.
  }
  return null;
}

export interface CachePersister {
  schedule(immediate?: boolean): void;
  cancel(): void;
}

export function createCachePersister<TData extends object>(
  cache: FlamingoCacheStorage | undefined,
  cacheKey: string,
  serverStore: ReadonlyMap<string, RecordEnvelope<TData>>,
  rt: LiveQueryRuntime,
): CachePersister {
  let persistTimer: ReturnType<typeof setTimeout> | null = null;

  const cancel = () => {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
  };

  const schedule = (immediate = false) => {
    if (!cache || rt.closed || !rt.hasBaseSnapshot || rt.serverSeq <= 0) return;
    const write = () => {
      persistTimer = null;
      if (rt.closed || !rt.hasBaseSnapshot || rt.serverSeq <= 0) return;
      const payload: CachedQuerySnapshot = {
        v: 1,
        seq: rt.serverSeq,
        truncated: rt.serverTruncated,
        records: [...serverStore.values()] as RecordEnvelope[],
      };
      void cache.set(cacheKey, JSON.stringify(payload));
    };
    cancel();
    if (immediate) write();
    else persistTimer = setTimeout(write, CACHE_PERSIST_DEBOUNCE_MS);
  };

  return { schedule, cancel };
}

export interface LiveConnectionContext<TData extends object> {
  rt: LiveQueryRuntime;
  serverStore: Map<string, RecordEnvelope<TData>>;
  ledger?: MutationLedger;
  cache?: FlamingoCacheStorage;
  cacheKey: string;
  mapRecord: (raw: RecordEnvelope) => RecordEnvelope<TData>;
  projectAndEmit: () => void;
  syncAssetRefresh: () => void;
  scheduleCachePersist: (immediate: boolean) => void;
  start: (nextStatus: LiveQueryStatus, resumeAfterSeq?: number) => void;
  onRevoked?: () => void;
}

export function applyLiveQueryFrame<TData extends object>(
  ctx: LiveConnectionContext<TData>,
  frame: LiveQueryServerFrame,
): void {
  const { rt, serverStore, ledger, cache, cacheKey, mapRecord } = ctx;
  if (frame.op === "subscribed") {
    // Do not mark an `afterSeq` cache resume as live yet: DatabaseDO sends `subscribed`
    // before checking compaction (`overflow`) and replaying missed events, then sends `synced`.
    return;
  }

  if (frame.op === "synced") {
    // Never mark a query live or persist an empty store if we have never received a base snapshot.
    if (!rt.hasBaseSnapshot) {
      rt.waitingForAfterSeqConfirm = false;
      rt.pendingEventSeq = 0;
      ctx.start("reconnecting");
      return;
    }
    rt.waitingForAfterSeqConfirm = false;
    rt.serverSeq = Math.max(rt.serverSeq, frame.seq, rt.pendingEventSeq);
    rt.pendingEventSeq = 0;
    rt.status = "live";
    rt.fromCache = false;
    rt.currentError = null;
    ledger?.cleanupConfirmed();
    ctx.projectAndEmit();
    ctx.syncAssetRefresh();
    ctx.scheduleCachePersist(false);
    return;
  }

  if (frame.op === "snapshot") {
    try {
      rt.waitingForAfterSeqConfirm = false;
      rt.pendingEventSeq = 0;
      serverStore.clear();
      for (const raw of frame.records) {
        const rec = mapRecord(raw);
        serverStore.set(rec.path, rec);
      }
      rt.serverSeq = frame.seq;
      rt.serverTruncated = Boolean(frame.truncated);
      rt.hasBaseSnapshot = true;
      rt.status = "live";
      rt.fromCache = false;
      rt.currentError = null;
      ledger?.cleanupConfirmed();
      ctx.projectAndEmit();
      ctx.syncAssetRefresh();
      ctx.scheduleCachePersist(true);
    } catch (err) {
      rt.currentError = err instanceof FlamingoError ? err : new FlamingoError("INVALID_QUERY", String(err));
      rt.status = "error";
      ctx.projectAndEmit();
      ctx.syncAssetRefresh();
    }
    return;
  }

  if (frame.op === "event") {
    // Ignore live events that arrive before an initial snapshot (or hydrated cache base) has loaded;
    // applying them to an empty store would advance serverSeq and poison the persistent cache with
    // only the newly touched record(s).
    if (!rt.hasBaseSnapshot) {
      return;
    }
    try {
      if (frame.event === "create" || frame.event === "update" || frame.event === "enter") {
        const rec = mapRecord(frame.record);
        const existing = serverStore.get(rec.path);
        // Monotonic version guard: never let an older replayed event overwrite a newer record version.
        if (
          !existing ||
          typeof rec.version !== "number" ||
          typeof existing.version !== "number" ||
          rec.version >= existing.version
        ) {
          serverStore.set(rec.path, rec);
        }
      } else if (frame.event === "delete" || frame.event === "leave") {
        const existing = serverStore.get(frame.record.path);
        if (
          !existing ||
          typeof frame.record.version !== "number" ||
          typeof existing.version !== "number" ||
          frame.record.version >= existing.version
        ) {
          serverStore.delete(frame.record.path);
        }
      }
      if (rt.waitingForAfterSeqConfirm) {
        rt.pendingEventSeq = Math.max(rt.pendingEventSeq, frame.seq);
      } else {
        rt.serverSeq = Math.max(rt.serverSeq, frame.seq);
      }
      if (frame.clientMutationId) {
        // Confirm immediately so an optimistic op (e.g. $inc) is never applied twice
        // when the WebSocket event arrives before the write RPC reply.
        ledger?.confirm(frame.clientMutationId, frame.seq);
      }
      if (!rt.waitingForAfterSeqConfirm) {
        rt.status = "live";
        rt.fromCache = false;
      }
      rt.currentError = null;
      ledger?.cleanupConfirmed();
      ctx.projectAndEmit();
      ctx.syncAssetRefresh();
      ctx.scheduleCachePersist(false);
    } catch (err) {
      rt.currentError = err instanceof FlamingoError ? err : new FlamingoError("INVALID_QUERY", String(err));
      rt.status = "error";
      ctx.projectAndEmit();
      ctx.syncAssetRefresh();
    }
    return;
  }

  if (frame.op === "overflow") {
    // Automatically re-sync from a fresh snapshot while keeping existing records visible.
    ctx.start("reconnecting");
    return;
  }

  if (frame.op === "error") {
    rt.waitingForAfterSeqConfirm = false;
    rt.pendingEventSeq = 0;
    const code = isErrorCode(frame.code) ? frame.code : "INTERNAL_ERROR";
    rt.currentError = new FlamingoError(code, frame.message, {
      hint: frame.hint,
    });
    if (frame.code === "RULE_DENIED" || frame.code === "UNAUTHENTICATED" || frame.code === "FORBIDDEN_SCOPE") {
      // Never keep cached records once access is revoked.
      serverStore.clear();
      rt.serverSeq = 0;
      rt.hasBaseSnapshot = false;
      rt.fromCache = false;
      void cache?.delete(cacheKey);
      ctx.onRevoked?.();
    }
    rt.status = "error";
    ctx.projectAndEmit();
    ctx.syncAssetRefresh();
  }
}

export function hydrateAndStartLiveQuery<TData extends object>(
  ctx: LiveConnectionContext<TData>,
): void {
  const { cache, cacheKey, serverStore, mapRecord, rt, start } = ctx;
  if (cache) {
    // Hydrate from persistent cache first so reload paints in <5ms and resumes with `afterSeq`.
    void cache
      .get(cacheKey)
      .then((raw) => {
        if (rt.closed) return;
        const cached = parseCachedSnapshot(raw);
        if (cached && cached.seq > rt.serverSeq) {
          try {
            serverStore.clear();
            for (const item of cached.records) {
              const rec = mapRecord(item);
              serverStore.set(rec.path, rec);
            }
            rt.serverSeq = cached.seq;
            rt.serverTruncated = cached.truncated;
            rt.hasBaseSnapshot = true;
            rt.fromCache = true;
            start("reconnecting", cached.seq);
            return;
          } catch {
            void cache.delete(cacheKey);
          }
        }
        start(rt.serverSeq > 0 ? "reconnecting" : "connecting", rt.serverSeq > 0 ? rt.serverSeq : undefined);
      })
      .catch(() => {
        if (rt.closed) return;
        start(rt.serverSeq > 0 ? "reconnecting" : "connecting", rt.serverSeq > 0 ? rt.serverSeq : undefined);
      });
  } else {
    start(rt.serverSeq > 0 ? "reconnecting" : "connecting", rt.serverSeq > 0 ? rt.serverSeq : undefined);
  }
}
