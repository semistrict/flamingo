import type { RpcStub } from "capnweb";
import type { HttpTransport } from "@flamingo/client";
import type {
  CommentsDatabaseRpcApi,
  LiveQueryServerFrame,
  SiteAnchor,
  SiteHighlightRangeSpec,
  SiteMarkerSpec,
  RecordEnvelope,
} from "@flamingo/protocol";
import { createScopedShellCache } from "../cache.ts";
import { normalizeCommentRoute } from "./actions.ts";
import { colorForId, initialsFor, type CommentAuthorData } from "./format.ts";
import type { CommentsStore } from "./store.ts";

const CACHE_KEY = "snapshot:v1";

export function countOpenOnRoute(store: CommentsStore, activeRoute: string): number {
  let count = 0;
  for (const t of store.threadsById.values()) {
    if (
      (t.data.status || "open") === "open" &&
      normalizeCommentRoute(typeof t.data.route === "string" ? t.data.route : "/") === activeRoute
    ) {
      count++;
    }
  }
  return count;
}

export function buildOverlaySpecs(
  store: CommentsStore,
  activeRoute: string,
  activeThreadId: string | null,
  hoveredThreadId: string | null,
): { highlights: SiteHighlightRangeSpec[]; markers: SiteMarkerSpec[] } {
  const openOnRoute = [...store.threadsById.values()]
    .filter(
      (t) =>
        (t.data.status || "open") === "open" &&
        normalizeCommentRoute(typeof t.data.route === "string" ? t.data.route : "/") === activeRoute,
    )
    .sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""));

  const highlights: SiteHighlightRangeSpec[] = [];
  const markers: SiteMarkerSpec[] = [];

  for (const t of openOnRoute) {
    const anchor = t.data.anchor as SiteAnchor | undefined;
    if (!anchor) continue;
    const isActive = t.id === activeThreadId || t.id === hoveredThreadId;
    if (anchor.type === "text") {
      highlights.push({ id: t.id, anchor, variant: isActive ? "active" : "default" });
    } else if (anchor.type === "point") {
      const author = (t.data.author as CommentAuthorData | undefined) ?? {};
      const name = author.agentName || author.name || t.ownerId || "Member";
      markers.push({
        id: t.id,
        anchor,
        label: initialsFor(name),
        title: `${name}: ${String(t.data.body || "").slice(0, 120)}`,
        color: colorForId(author.id || t.ownerId || t.id),
        active: isActive,
        dot: store.threadMentionsAgent(t),
      });
    }
  }

  return { highlights, markers };
}

export function startCommentsSync(opts: {
  orgId: string;
  databaseId: string;
  cachePartition: string;
  cacheVersion?: string;
  ns: string;
  http: HttpTransport;
  commentsDb: () => RpcStub<CommentsDatabaseRpcApi>;
  store: CommentsStore;
  onSnapshotLoaded: () => void;
  onRenderAll: () => void;
  onApplyDeepLink: () => void;
}): void {
  const {
    orgId,
    databaseId,
    cachePartition,
    cacheVersion,
    ns,
    http,
    commentsDb,
    store,
    onSnapshotLoaded,
    onRenderAll,
    onApplyDeepLink,
  } = opts;
  const cache = createScopedShellCache(orgId, databaseId, cachePartition, ns, cacheVersion);
  let lastSeq: number | undefined;
  let hasBaseSnapshot = false;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleCachePersist = () => {
    if (!hasBaseSnapshot) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (!hasBaseSnapshot) return;
      const records = store.getAllRecords();
      void cache.set(CACHE_KEY, JSON.stringify({ seq: lastSeq ?? 0, records })).catch(() => {});
    }, 120);
  };

  // Hydrate immediately from IndexedDB for instant paint on reload
  void cache
    .get(CACHE_KEY)
    .then((raw) => {
      if (!raw) return;
      const parsed = JSON.parse(raw) as { seq?: number; records?: RecordEnvelope[] };
      if (!Array.isArray(parsed.records)) return;
      for (const rec of parsed.records) store.ingestRecord(rec);
      if (typeof parsed.seq === "number" && parsed.seq > 0) {
        lastSeq = parsed.seq;
        hasBaseSnapshot = true;
      }
      onRenderAll();
      onApplyDeepLink();
    })
    .catch(() => {});

  void commentsDb()
    .actors()
    .then((actors) => {
      store.setDbAgents(actors);
    })
    .catch(() => {});

  http.subscribe(
    {
      op: "subscribe",
      subId: "flamingo-comments",
      collection: ns,
      collectionGroup: false,
      recursive: true,
      limit: 100,
      includeInitial: true,
    },
    (frameMsg: LiveQueryServerFrame) => {
      if (frameMsg.op === "snapshot") {
        hasBaseSnapshot = true;
        onSnapshotLoaded();
        store.clearRecords();
        for (const rec of frameMsg.records) store.ingestRecord(rec);
        if (typeof frameMsg.seq === "number") lastSeq = frameMsg.seq;
        onRenderAll();
        onApplyDeepLink();
        scheduleCachePersist();
      } else if (frameMsg.op === "event") {
        if (!hasBaseSnapshot) return;
        if (frameMsg.event === "delete" || frameMsg.event === "leave") {
          store.removeRecord(frameMsg.record);
        } else {
          store.ingestRecord(frameMsg.record);
        }
        if (typeof frameMsg.seq === "number") lastSeq = frameMsg.seq;
        onRenderAll();
        if (frameMsg.event !== "delete" && frameMsg.event !== "leave") {
          onApplyDeepLink();
        }
        scheduleCachePersist();
      }
    },
  );
}
