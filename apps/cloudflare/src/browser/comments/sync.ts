import { newMessagePortRpcSession, RpcTarget, type RpcStub } from "capnweb";
import type { HttpTransport } from "@flamingo/client";
import type {
  CommentsDatabaseRpcApi,
  LiveQueryServerFrame,
  SiteAnchor,
  SiteAnchorTriggerEvent,
  SiteBridgeRpcApi,
  SiteHighlightRangeSpec,
  SiteMarkerSpec,
  RecordEnvelope,
} from "@flamingo/protocol";
import { createScopedShellCache } from "../cache.ts";
import type { ShellBridgeCallbackApi } from "../page-bridge/types.ts";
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

export class CommentsBridgeCallbacks extends RpcTarget implements ShellBridgeCallbackApi {
  private readonly ownerId: string;
  private readonly onOpenComposer: (anchor: SiteAnchor, x: number, y: number) => void;
  private readonly onOpenThread: (threadId: string) => void;
  private readonly onHoverThread: (threadId: string | null) => void;
  private readonly onDetachedIds: (ids: string[]) => void;

  constructor(opts: {
    ownerId: string;
    onOpenComposer: (anchor: SiteAnchor, x: number, y: number) => void;
    onOpenThread: (threadId: string) => void;
    onHoverThread: (threadId: string | null) => void;
    onDetachedIds: (ids: string[]) => void;
  }) {
    super();
    this.ownerId = opts.ownerId;
    this.onOpenComposer = opts.onOpenComposer;
    this.onOpenThread = opts.onOpenThread;
    this.onHoverThread = opts.onHoverThread;
    this.onDetachedIds = opts.onDetachedIds;
  }

  onSelectionAction(ownerId: string, event: SiteAnchorTriggerEvent): void {
    if (ownerId !== this.ownerId) return;
    this.onOpenComposer(event.anchor, event.x, event.y);
  }

  onVisualAction(ownerId: string, event: SiteAnchorTriggerEvent): void {
    if (ownerId !== this.ownerId) return;
    this.onOpenComposer(event.anchor, event.x, event.y);
  }

  onHighlightClick(ownerId: string, itemId: string): void {
    if (ownerId !== this.ownerId) return;
    this.onOpenThread(itemId);
  }

  onMarkerClick(ownerId: string, markerId: string): void {
    if (ownerId !== this.ownerId) return;
    this.onOpenThread(markerId);
  }

  onMarkerHover(ownerId: string, markerId: string | null): void {
    if (ownerId !== this.ownerId) return;
    this.onHoverThread(markerId);
  }

  onDetachedChange(ownerId: string, ids: string[]): void {
    if (ownerId !== this.ownerId) return;
    this.onDetachedIds(ids);
  }
}

export function connectCommentsPageBridge(opts: {
  port: MessagePort;
  ownerId: string;
  selectionActions: Array<{ id: string; label: string; icon: "comment" }>;
  visualActions: Array<{ id: string; label: string; icon: "pin"; placingHint: string }>;
  onOpenComposer: (anchor: SiteAnchor, x: number, y: number) => void;
  onOpenThread: (threadId: string) => void;
  onHoverThread: (markerId: string | null) => void;
  onDetachedIds: (ids: string[]) => void;
}): RpcStub<SiteBridgeRpcApi> {
  const bridge = newMessagePortRpcSession<SiteBridgeRpcApi>(
    opts.port,
    new CommentsBridgeCallbacks({
      ownerId: opts.ownerId,
      onOpenComposer: opts.onOpenComposer,
      onOpenThread: opts.onOpenThread,
      onHoverThread: opts.onHoverThread,
      onDetachedIds: opts.onDetachedIds,
    }),
  );
  void bridge.setSelectionActions(opts.ownerId, opts.selectionActions).catch(() => {});
  void bridge.setVisualActions(opts.ownerId, opts.visualActions).catch(() => {});
  return bridge;
}

export function startCommentsSync(opts: {
  orgId: string;
  databaseId: string;
  cachePartition: string;
  ns: string;
  http: HttpTransport;
  commentsDb: () => RpcStub<CommentsDatabaseRpcApi>;
  store: CommentsStore;
  onSnapshotLoaded: () => void;
  onRenderAll: () => void;
  onApplyDeepLink: () => void;
}): void {
  const { orgId, databaseId, cachePartition, ns, http, commentsDb, store, onSnapshotLoaded, onRenderAll, onApplyDeepLink } = opts;
  const cache = createScopedShellCache(orgId, databaseId, cachePartition, ns);
  let lastSeq: number | undefined;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleCachePersist = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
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
      if (typeof parsed.seq === "number" && parsed.seq > 0) lastSeq = parsed.seq;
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
        onSnapshotLoaded();
        store.clearRecords();
        for (const rec of frameMsg.records) store.ingestRecord(rec);
        if (typeof frameMsg.seq === "number") lastSeq = frameMsg.seq;
        onRenderAll();
        onApplyDeepLink();
        scheduleCachePersist();
      } else if (frameMsg.op === "event") {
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
