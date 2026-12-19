/**
 * Built-in native Flamingo Shell Comments (`flamingo:comments`).
 *
 * Mounted directly inside the trusted site Shell's Shadow DOM (zero `/sandbox-ext/` iframe,
 * zero double Cap'n Web hop):
 *  - Renders the topbar `Comments` button + open thread count badge in `<flamingo-chrome slot="actions">`.
 *  - Renders the push-aside desktop comments drawer and floating composer popover directly in Shadow DOM.
 *  - Talks to `serverRoot().comments({ orgId, databaseId })` (attenuated `flamingo:comments` capability
 *    stamped with `surface: "comments"`) and reuses the Shell's shared LiveQuery socket + Page Bridge.
 */

import { newMessagePortRpcSession, RpcTarget, type RpcStub } from "capnweb";
import type { HttpTransport } from "@flamingo/client";
import {
  RESERVED_COMMENTS_COLLECTION,
  slugifyMentionHandle,
  type CommentsDatabaseRpcApi,
  type DatabaseAgentInfo,
  type FlamingoRpcRootApi,
  type LiveQueryServerFrame,
  type PageAnchor,
  type PageAnchorTriggerEvent,
  type PageBridgeRpcApi,
  type PageHighlightRangeSpec,
  type PageMarkerSpec,
  type PagePointAnchor,
  type PageTextAnchor,
  type PresenceViewer,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { ShellConfig } from "../../sites/shell-config.ts";
import { createScopedShellCache } from "../cache.ts";
import type { ShellBridgeCallbackApi } from "../page-bridge/types.ts";
import { openCommentsComposer, type ActiveComposerHandle, type MentionCandidate } from "./composer.ts";
import {
  colorForId,
  createCommentsSidebarView,
  extractMentions,
  initialsFor,
  type CommentAuthorData,
} from "./sidebar.ts";
import {
  COMMENTS_LAYER_CSS,
  COMMENTS_SIDEBAR_WIDTH_PX,
  CONTROLS_CSS,
  ICONS,
  svgIcon,
} from "./styles.ts";

const OWNER_ID = "comments";
const NS = RESERVED_COMMENTS_COLLECTION;
const CACHE_KEY = "snapshot:v1";
const SAFE_COMMENT_ROUTE_RE = /^\/[A-Za-z0-9._~/-]*$/;
const DEEP_LINK_HASH_PREFIX = "#fl-comment=";
const VALID_THREAD_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

function readDeepLinkedThreadId(): string | null {
  const rawHash = location.hash || "";
  if (!rawHash.startsWith(DEEP_LINK_HASH_PREFIX)) return null;
  const encoded = rawHash.slice(DEEP_LINK_HASH_PREFIX.length);
  if (!encoded) return null;
  try {
    const decoded = decodeURIComponent(encoded).trim();
    return VALID_THREAD_ID_RE.test(decoded) && decoded !== "." && decoded !== ".." ? decoded : null;
  } catch {
    return null;
  }
}

function clearDeepLinkHash(): void {
  if (/^#fl-comment=/i.test(location.hash)) {
    history.replaceState(null, "", location.pathname + location.search);
  }
}

function isSafeCommentRoute(route: string): boolean {
  return SAFE_COMMENT_ROUTE_RE.test(route) && !route.includes("..") && !route.includes("//");
}

function normalizeCommentRoute(route: string): string {
  const trimmed = route.trim();
  if (!trimmed) return "/";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const stripped = withLeading.length > 1 ? withLeading.replace(/\/+$/, "") || "/" : "/";
  return stripped === "/index.html" ? "/" : stripped;
}

const SELECTION_ACTIONS = [{ id: "comment", label: "Comment", icon: "comment" as const }];
const VISUAL_ACTIONS = [
  { id: "pin", label: "Pin", icon: "pin" as const, placingHint: "Click to place pin" },
];

export interface CommentsHandle {
  connectPageBridge(port: MessagePort): RpcStub<PageBridgeRpcApi>;
  routeChanged(route: string): void;
  pageUnloaded(): void;
}

function formatError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } };
    if (parsed?.error?.message) return parsed.error.message;
  } catch {
    // plain error message
  }
  return raw;
}

export function mountComments(opts: {
  config: ShellConfig;
  frame: HTMLIFrameElement;
  http: HttpTransport;
  serverRoot: () => RpcStub<FlamingoRpcRootApi>;
}): CommentsHandle {
  const { config, frame, http, serverRoot } = opts;

  function currentRouteFromLocation(): string {
    const pathname = location.pathname || "/";
    if (pathname.startsWith(config.siteBase)) {
      const rest = pathname.slice(config.siteBase.length);
      return rest.startsWith("/") ? rest : `/${rest}`;
    }
    return "/";
  }

  let activeRoute = normalizeCommentRoute(currentRouteFromLocation());
  let sidebarOpen = false;
  let activeThreadId: string | null = null;
  let hoveredThreadId: string | null = null;
  let draftAnchor: PageAnchor | null = null;
  let activeComposer: ActiveComposerHandle | null = null;
  let pageBridge: RpcStub<PageBridgeRpcApi> | null = null;
  let pageBridgePort: MessagePort | null = null;
  let pendingScroll: { anchor: PageAnchor; itemId: string } | null = null;
  let pendingDeepLinkThreadId: string | null = readDeepLinkedThreadId();
  let snapshotLoaded = false;

  let dbAgents: DatabaseAgentInfo[] = [];
  let presenceViewers: PresenceViewer[] = [];

  const threadsById = new Map<string, RecordEnvelope>();
  const repliesByThread = new Map<string, Map<string, RecordEnvelope>>();
  const reactionsByTarget = new Map<string, Map<string, string[]>>();
  const detachedIds = new Set<string>();

  const commentsDb = (): RpcStub<CommentsDatabaseRpcApi> =>
    serverRoot().comments({ orgId: config.orgId, databaseId: config.databaseId });

  /* ----------------------------- Topbar Control & Shadow Layer ----------------------------- */

  const controlsHost = document.createElement("flamingo-comments-control");
  controlsHost.setAttribute("slot", "actions");
  const controlsShadow = controlsHost.attachShadow({ mode: "open" });
  const controlsStyle = document.createElement("style");
  controlsStyle.textContent = CONTROLS_CSS;

  const topbarBtn = document.createElement("button");
  topbarBtn.type = "button";
  topbarBtn.className = "btn";
  topbarBtn.title = "Comments";
  topbarBtn.append(svgIcon(ICONS.comment, 13));
  const btnLabel = document.createElement("span");
  btnLabel.className = "btn-label";
  btnLabel.textContent = "Comments";
  const badgeEl = document.createElement("span");
  badgeEl.className = "badge zero";
  badgeEl.textContent = "0";
  topbarBtn.append(btnLabel, badgeEl);
  topbarBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    setSidebarOpen(!sidebarOpen);
  });
  controlsShadow.append(controlsStyle, topbarBtn);

  const chromeHost = document.querySelector("flamingo-chrome");
  if (chromeHost) {
    chromeHost.appendChild(controlsHost);
  }

  const hostEl = document.createElement("flamingo-comments-layer");
  hostEl.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147482995;display:block;";
  const hostShadow = hostEl.attachShadow({ mode: "open" });
  const hostStyle = document.createElement("style");
  hostStyle.textContent = COMMENTS_LAYER_CSS;
  hostShadow.append(hostStyle);
  document.body.appendChild(hostEl);

  /* ----------------------------- Data Ingestion ----------------------------- */

  const threadReactionRe = new RegExp(`^${NS}/([^/]+)/reactions$`);
  const replyRe = new RegExp(`^${NS}/([^/]+)/replies$`);
  const replyReactionRe = new RegExp(`^${NS}/([^/]+)/replies/([^/]+)/reactions$`);

  function setUserReaction(targetPath: string, uid: string, emojisRaw: unknown): void {
    const emojis = Array.isArray(emojisRaw)
      ? emojisRaw.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
      : [];
    let map = reactionsByTarget.get(targetPath);
    if (!map) {
      map = new Map();
      reactionsByTarget.set(targetPath, map);
    }
    if (emojis.length === 0) map.delete(uid);
    else map.set(uid, emojis);
  }

  function ingestRecord(rec: RecordEnvelope): void {
    if (!rec || typeof rec.path !== "string") return;
    if (rec.collection === NS) {
      threadsById.set(rec.id, rec);
      return;
    }
    const rm = replyRe.exec(rec.collection);
    if (rm) {
      let map = repliesByThread.get(rm[1]!);
      if (!map) {
        map = new Map();
        repliesByThread.set(rm[1]!, map);
      }
      map.set(rec.id, rec);
      return;
    }
    const trm = threadReactionRe.exec(rec.collection);
    if (trm) {
      setUserReaction(`${NS}/${trm[1]!}`, rec.id, rec.data.emojis);
      return;
    }
    const rrm = replyReactionRe.exec(rec.collection);
    if (rrm) {
      setUserReaction(`${NS}/${rrm[1]!}/replies/${rrm[2]!}`, rec.id, rec.data.emojis);
    }
  }

  function removeRecord(rec: RecordEnvelope): void {
    if (!rec || typeof rec.path !== "string") return;
    if (rec.collection === NS) {
      threadsById.delete(rec.id);
      repliesByThread.delete(rec.id);
      reactionsByTarget.delete(rec.path);
      if (activeThreadId === rec.id) {
        activeThreadId = null;
        sidebar.setActiveThread(null);
      }
      return;
    }
    const rm = replyRe.exec(rec.collection);
    if (rm) {
      repliesByThread.get(rm[1]!)?.delete(rec.id);
      reactionsByTarget.delete(rec.path);
      return;
    }
    const trm = threadReactionRe.exec(rec.collection);
    if (trm) {
      reactionsByTarget.get(`${NS}/${trm[1]!}`)?.delete(rec.id);
      return;
    }
    const rrm = replyReactionRe.exec(rec.collection);
    if (rrm) {
      reactionsByTarget.get(`${NS}/${rrm[1]!}/replies/${rrm[2]!}`)?.delete(rec.id);
    }
  }

  function aggregatedReactionsFor(targetPath: string): Array<{ emoji: string; users: string[] }> {
    const byUser = reactionsByTarget.get(targetPath);
    if (!byUser || byUser.size === 0) return [];
    const byEmoji = new Map<string, string[]>();
    for (const [uid, emojis] of byUser.entries()) {
      for (const em of emojis) {
        let list = byEmoji.get(em);
        if (!list) {
          list = [];
          byEmoji.set(em, list);
        }
        if (!list.includes(uid)) list.push(uid);
      }
    }
    return [...byEmoji.entries()].map(([emoji, users]) => ({ emoji, users }));
  }

  function isKnownAgentHandle(handle: string): boolean {
    const clean = slugifyMentionHandle(handle);
    if (clean === "agent") return true;
    return dbAgents.some((a) => slugifyMentionHandle(a.handle || a.name) === clean);
  }

  function threadMentionsAgent(thread: RecordEnvelope): boolean {
    const rootMentions = Array.isArray(thread.data.mentions) ? (thread.data.mentions as string[]) : [];
    if (rootMentions.some((m) => isKnownAgentHandle(m))) return true;
    const replies = repliesByThread.get(thread.id);
    if (replies) {
      for (const r of replies.values()) {
        const rm = Array.isArray(r.data.mentions) ? (r.data.mentions as string[]) : [];
        if (rm.some((m) => isKnownAgentHandle(m))) return true;
      }
    }
    return false;
  }

  function getMentionCandidates(): MentionCandidate[] {
    const byHandle = new Map<string, MentionCandidate>();
    for (const ag of dbAgents) {
      const handle = slugifyMentionHandle(ag.handle || ag.name);
      byHandle.set(handle, { handle, name: ag.name || handle, isAgent: true });
    }
    if (byHandle.size === 0) {
      byHandle.set("agent", { handle: "agent", name: "Agent", isAgent: true });
    }
    for (const v of presenceViewers) {
      const handle = slugifyMentionHandle(v.name || v.id);
      if (!byHandle.has(handle)) byHandle.set(handle, { handle, name: v.name || handle, isAgent: false });
    }
    for (const t of threadsById.values()) {
      const a = t.data.author as CommentAuthorData | undefined;
      if (a?.name) {
        const handle = slugifyMentionHandle(a.handle || a.name);
        if (!byHandle.has(handle)) {
          byHandle.set(handle, { handle, name: a.name, isAgent: a.type === "agent" || Boolean(a.agentName) });
        }
      }
    }
    return [...byHandle.values()];
  }

  /* ----------------------------- Mutations ----------------------------- */

  async function createThread(anchor: PageAnchor, body: string): Promise<RecordEnvelope> {
    const created = await commentsDb().create(NS, {
      route: activeRoute,
      status: "open",
      anchor,
      body,
      mentions: extractMentions(body),
      author: { $actor: "caller" },
      resolvedBy: null,
      resolvedAt: null,
    });
    ingestRecord(created);
    return created;
  }

  async function submitReply(threadId: string, body: string): Promise<void> {
    try {
      const created = await commentsDb().create(`${NS}/${threadId}/replies`, {
        body,
        mentions: extractMentions(body),
        author: { $actor: "caller" },
      });
      ingestRecord(created);
      renderAll();
    } catch (err) {
      sidebar.showToast(formatError(err));
    }
  }

  async function toggleResolve(thread: RecordEnvelope): Promise<void> {
    const nextStatus = (thread.data.status || "open") === "resolved" ? "open" : "resolved";
    try {
      const updated = await commentsDb().update(thread.path, {
        status: nextStatus,
        resolvedBy: nextStatus === "resolved" ? { $actor: "caller" } : null,
        resolvedAt: nextStatus === "resolved" ? { $serverTimestamp: true } : null,
      });
      ingestRecord(updated);
      renderAll();
    } catch (err) {
      sidebar.showToast(formatError(err));
    }
  }

  async function toggleReaction(targetPath: string, emoji: string): Promise<void> {
    const uid = config.viewer.uid;
    if (!uid) {
      sidebar.showToast("Sign in to react to comments.");
      return;
    }
    const cleanEmoji = emoji.trim().slice(0, 32);
    if (!cleanEmoji) return;
    const currentList = [...(reactionsByTarget.get(targetPath)?.get(uid) ?? [])];
    const idx = currentList.indexOf(cleanEmoji);
    if (idx >= 0) currentList.splice(idx, 1);
    else currentList.push(cleanEmoji);

    const reactionCol = `${targetPath}/reactions`;
    const reactionDocPath = `${reactionCol}/${uid}`;
    try {
      if (currentList.length === 0) {
        await commentsDb().delete(reactionDocPath).catch(() => {});
        reactionsByTarget.get(targetPath)?.delete(uid);
      } else {
        const existing = reactionsByTarget.get(targetPath)?.has(uid);
        if (existing) {
          const updated = await commentsDb().update(reactionDocPath, { emojis: currentList });
          ingestRecord(updated);
        } else {
          try {
            const created = await commentsDb().create(reactionCol, { emojis: currentList }, { id: uid });
            ingestRecord(created);
          } catch {
            const updated = await commentsDb().update(reactionDocPath, { emojis: currentList });
            ingestRecord(updated);
          }
        }
      }
      renderAll();
    } catch (err) {
      sidebar.showToast(formatError(err));
    }
  }

  async function saveEdit(path: string, body: string): Promise<void> {
    try {
      const updated = await commentsDb().update(path, { body, mentions: extractMentions(body) });
      ingestRecord(updated);
      renderAll();
    } catch (err) {
      sidebar.showToast(formatError(err));
    }
  }

  async function deleteItem(rec: RecordEnvelope): Promise<void> {
    try {
      await commentsDb().delete(rec.path);
      removeRecord(rec);
      renderAll();
    } catch (err) {
      sidebar.showToast(formatError(err));
    }
  }

  /* ----------------------------- Sidebar & Page Bridge Sync ----------------------------- */

  function setSidebarOpen(open: boolean): void {
    sidebarOpen = open;
    sidebar.shellEl.classList.toggle("open", open);
    topbarBtn.classList.toggle("active", open);
    document.documentElement.style.setProperty(
      "--flamingo-comments-sidebar-width",
      open ? `${COMMENTS_SIDEBAR_WIDTH_PX}px` : "0px",
    );
    if (open) {
      void commentsDb()
        .actors()
        .then((actors) => {
          dbAgents = actors;
        })
        .catch(() => {});
    }
  }

  function syncPageOverlays(): void {
    if (!pageBridge) return;
    const openOnRoute = [...threadsById.values()]
      .filter(
        (t) =>
          (t.data.status || "open") === "open" &&
          normalizeCommentRoute(typeof t.data.route === "string" ? t.data.route : "/") === activeRoute,
      )
      .sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""));

    const highlights: PageHighlightRangeSpec[] = [];
    const markers: PageMarkerSpec[] = [];

    for (const t of openOnRoute) {
      const anchor = t.data.anchor as PageAnchor | undefined;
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
          dot: threadMentionsAgent(t),
        });
      }
    }

    void pageBridge
      .setHighlights(OWNER_ID, highlights, draftAnchor?.type === "text" ? (draftAnchor as PageTextAnchor) : null)
      .catch(() => {});
    void pageBridge
      .setMarkers(OWNER_ID, markers, draftAnchor?.type === "point" ? (draftAnchor as PagePointAnchor) : null)
      .catch(() => {});
  }

  async function openComposer(anchor: PageAnchor, x: number, y: number): Promise<void> {
    activeComposer?.close();
    draftAnchor = anchor;
    syncPageOverlays();

    const res = await openCommentsComposer(
      {
        hostShadow,
        frame,
        sidebarOpen,
        anchor,
        route: activeRoute,
        x,
        y,
        mentions: getMentionCandidates(),
      },
      (handle) => {
        activeComposer = handle;
      },
    );
    activeComposer = null;
    draftAnchor = null;

    if (res?.body && res.body.trim()) {
      try {
        const created = await createThread(anchor, res.body.trim());
        activeThreadId = created.id;
        sidebar.setActiveThread(created.id, "open");
        setSidebarOpen(true);
        renderAll();
        sidebar.scrollToThreadCard(created.id);
      } catch (err) {
        sidebar.showToast(formatError(err));
      }
    }
    syncPageOverlays();
  }

  function openThread(threadId: string): void {
    const t = threadsById.get(threadId);
    const tab = t && (t.data.status || "open") === "resolved" ? "resolved" : "open";
    activeThreadId = threadId;
    sidebar.setActiveThread(threadId, tab);
    setSidebarOpen(true);
    renderAll();
    sidebar.scrollToThreadCard(threadId);
  }

  function applyDeepLinkIfReady(): void {
    if (!pendingDeepLinkThreadId) return;
    const thread = threadsById.get(pendingDeepLinkThreadId);
    if (!thread) {
      if (snapshotLoaded) {
        pendingDeepLinkThreadId = null;
        clearDeepLinkHash();
      }
      return;
    }
    const threadRoute = normalizeCommentRoute(typeof thread.data.route === "string" ? thread.data.route : "/");
    if (threadRoute !== activeRoute) {
      if (snapshotLoaded) {
        pendingDeepLinkThreadId = null;
        clearDeepLinkHash();
      }
      return;
    }
    pendingDeepLinkThreadId = null;
    clearDeepLinkHash();
    openThread(thread.id);
    const anchor = (thread.data.anchor as PageAnchor | undefined) ?? { type: "page" };
    if (pageBridge) {
      void pageBridge.scrollTo(anchor, { pulse: true, itemId: thread.id }).catch(() => {});
    } else {
      pendingScroll = { anchor, itemId: thread.id };
    }
  }

  function renderAll(): void {
    let openOnRoute = 0;
    for (const t of threadsById.values()) {
      if (
        (t.data.status || "open") === "open" &&
        normalizeCommentRoute(typeof t.data.route === "string" ? t.data.route : "/") === activeRoute
      ) {
        openOnRoute++;
      }
    }
    badgeEl.textContent = String(openOnRoute);
    badgeEl.className = `badge${openOnRoute === 0 ? " zero" : ""}`;
    sidebar.render();
    syncPageOverlays();
  }

  const sidebar = createCommentsSidebarView(hostShadow, {
    getViewer: () => ({
      uid: config.viewer.uid,
      name: config.viewer.name,
      isOwner: Boolean(config.viewerIsOwner),
    }),
    getActiveRoute: () => activeRoute,
    getThreads: () => [...threadsById.values()],
    getReplies: (threadId) => {
      const m = repliesByThread.get(threadId);
      return m ? [...m.values()].sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || "")) : [];
    },
    getAggregatedReactions: aggregatedReactionsFor,
    isDetached: (threadId) => detachedIds.has(threadId),
    isKnownAgentHandle,
    getMentionCandidates,
    onClose: () => setSidebarOpen(false),
    onOpenPageComment: () => void openComposer({ type: "page" }, 40, 24),
    onSelectThread: (thread) => {
      activeThreadId = thread.id;
      const anchor = (thread.data.anchor as PageAnchor | undefined) ?? { type: "page" };
      const rawThreadRoute = typeof thread.data.route === "string" && thread.data.route ? thread.data.route : "/";
      if (!isSafeCommentRoute(rawThreadRoute)) {
        sidebar.showToast("Cannot navigate to an invalid comment route.");
        syncPageOverlays();
        return;
      }
      const threadRoute = normalizeCommentRoute(rawThreadRoute);
      if (threadRoute !== activeRoute) {
        pendingScroll = { anchor, itemId: thread.id };
        frame.src = `${config.sandboxBase}${threadRoute}`;
      } else {
        void pageBridge?.scrollTo(anchor, { pulse: true, itemId: thread.id }).catch(() => {});
      }
      syncPageOverlays();
    },
    onHoverThread: (threadId) => {
      hoveredThreadId = threadId;
      syncPageOverlays();
    },
    onSubmitReply: submitReply,
    onToggleResolve: toggleResolve,
    onToggleReaction: toggleReaction,
    onSaveEdit: saveEdit,
    onDeleteItem: deleteItem,
  });

  /* ----------------------------- Page Bridge RPC Callbacks ----------------------------- */

  class CommentsBridgeCallbacks extends RpcTarget implements ShellBridgeCallbackApi {
    onSelectionAction(ownerId: string, event: PageAnchorTriggerEvent): void {
      if (ownerId !== OWNER_ID) return;
      void openComposer(event.anchor, event.x, event.y);
    }

    onVisualAction(ownerId: string, event: PageAnchorTriggerEvent): void {
      if (ownerId !== OWNER_ID) return;
      void openComposer(event.anchor, event.x, event.y);
    }

    onHighlightClick(ownerId: string, itemId: string): void {
      if (ownerId !== OWNER_ID) return;
      openThread(itemId);
    }

    onMarkerClick(ownerId: string, markerId: string): void {
      if (ownerId !== OWNER_ID) return;
      openThread(markerId);
    }

    onMarkerHover(ownerId: string, markerId: string | null): void {
      if (ownerId !== OWNER_ID) return;
      hoveredThreadId = markerId;
      syncPageOverlays();
    }

    onDetachedChange(ownerId: string, ids: string[]): void {
      if (ownerId !== OWNER_ID) return;
      detachedIds.clear();
      for (const id of ids) detachedIds.add(id);
      sidebar.render();
    }
  }

  /* ----------------------------- Cache, LiveQuery & Presence ----------------------------- */

  const cachePartition = config.cachePartition ?? config.viewer.uid;
  const cache = createScopedShellCache(config.orgId, config.databaseId, cachePartition, NS);
  let lastSeq: number | undefined;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleCachePersist = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      const records: RecordEnvelope[] = [
        ...threadsById.values(),
        ...[...repliesByThread.values()].flatMap((m) => [...m.values()]),
      ];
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
      for (const rec of parsed.records) ingestRecord(rec);
      if (typeof parsed.seq === "number" && parsed.seq > 0) lastSeq = parsed.seq;
      renderAll();
      applyDeepLinkIfReady();
    })
    .catch(() => {});

  window.addEventListener("hashchange", () => {
    const threadId = readDeepLinkedThreadId();
    if (!threadId) return;
    pendingDeepLinkThreadId = threadId;
    applyDeepLinkIfReady();
  });

  window.addEventListener("flamingo:presence", ((ev: CustomEvent<{ viewers?: PresenceViewer[] }>) => {
    if (Array.isArray(ev.detail?.viewers)) presenceViewers = ev.detail.viewers;
  }) as EventListener);

  void commentsDb()
    .actors()
    .then((actors) => {
      dbAgents = actors;
    })
    .catch(() => {});

  http.subscribe(
    {
      op: "subscribe",
      subId: "flamingo-comments",
      collection: NS,
      collectionGroup: false,
      recursive: true,
      limit: 100,
      includeInitial: true,
    },
    (frameMsg: LiveQueryServerFrame) => {
      if (frameMsg.op === "snapshot") {
        snapshotLoaded = true;
        threadsById.clear();
        repliesByThread.clear();
        reactionsByTarget.clear();
        for (const rec of frameMsg.records) ingestRecord(rec);
        if (typeof frameMsg.seq === "number") lastSeq = frameMsg.seq;
        renderAll();
        applyDeepLinkIfReady();
        scheduleCachePersist();
      } else if (frameMsg.op === "event") {
        if (frameMsg.event === "delete" || frameMsg.event === "leave") {
          removeRecord(frameMsg.record);
        } else {
          ingestRecord(frameMsg.record);
        }
        if (typeof frameMsg.seq === "number") lastSeq = frameMsg.seq;
        renderAll();
        if (frameMsg.event !== "delete" && frameMsg.event !== "leave") {
          applyDeepLinkIfReady();
        }
        scheduleCachePersist();
      }
    },
  );

  renderAll();

  return {
    connectPageBridge(port: MessagePort): RpcStub<PageBridgeRpcApi> {
      pageBridgePort?.close();
      pageBridgePort = port;
      pageBridge = newMessagePortRpcSession<PageBridgeRpcApi>(port, new CommentsBridgeCallbacks());
      void pageBridge.setSelectionActions(OWNER_ID, SELECTION_ACTIONS).catch(() => {});
      void pageBridge.setVisualActions(OWNER_ID, VISUAL_ACTIONS).catch(() => {});
      syncPageOverlays();
      if (pendingScroll) {
        const target = pendingScroll;
        pendingScroll = null;
        setTimeout(() => {
          void pageBridge?.scrollTo(target.anchor, { pulse: true, itemId: target.itemId }).catch(() => {});
        }, 80);
      }
      return pageBridge;
    },

    routeChanged(route: string): void {
      activeRoute = normalizeCommentRoute(route);
      renderAll();
      applyDeepLinkIfReady();
    },

    pageUnloaded(): void {
      activeComposer?.close();
      pageBridgePort?.close();
      pageBridgePort = null;
      pageBridge = null;
    },
  };
}
