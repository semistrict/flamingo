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

import type { RpcStub } from "capnweb";
import type { HttpTransport } from "@flamingo/client";
import {
  RESERVED_COMMENTS_COLLECTION,
  type CommentsDatabaseRpcApi,
  type FlamingoRpcRootApi,
  type SiteAnchor,
  type SiteBridgeRpcApi,
  type SitePointAnchor,
  type SiteTextAnchor,
  type PresenceViewer,
} from "@flamingo/protocol";
import type { ShellConfig } from "../../sites/shell-config.ts";
import {
  clearDeepLinkHash,
  createCommentsActions,
  currentRouteFromLocation,
  formatError,
  isSafeCommentRoute,
  normalizeCommentRoute,
  readDeepLinkedThreadId,
  resolveDeepLink,
} from "./actions.ts";
import { openCommentsComposer, type ActiveComposerHandle } from "./composer.ts";
import { mountCommentsControls } from "./controls.ts";
import { createCommentsSidebarView } from "./sidebar.ts";
import { createCommentsStore } from "./store.ts";
import { COMMENTS_SIDEBAR_WIDTH_PX } from "./styles.ts";
import type { PageBridgeCommentsConsumer } from "../shell/page-bridge-hub.ts";
import { buildOverlaySpecs, countOpenOnRoute, startCommentsSync } from "./sync.ts";

const OWNER_ID = "comments";
const NS = RESERVED_COMMENTS_COLLECTION;
const SELECTION_ACTIONS = [{ id: "comment", label: "Comment", icon: "comment" as const }];
const VISUAL_ACTIONS = [
  { id: "pin", label: "Pin", icon: "pin" as const, placingHint: "Click to place pin" },
];

export interface CommentsHandle {
  readonly callbacks: PageBridgeCommentsConsumer;
  attachPageBridge(bridge: RpcStub<SiteBridgeRpcApi>): void;
  routeChanged(route: string): void;
  pageUnloaded(): void;
}

export function mountComments(opts: {
  config: ShellConfig;
  getFrame: () => HTMLIFrameElement;
  navigateToRoute: (route: string) => void;
  http: HttpTransport;
  serverRoot: () => RpcStub<FlamingoRpcRootApi>;
}): CommentsHandle {
  const { config, getFrame, navigateToRoute, http, serverRoot } = opts;

  let activeRoute = normalizeCommentRoute(currentRouteFromLocation(config.siteBase));
  let sidebarOpen = false;
  let activeThreadId: string | null = null;
  let hoveredThreadId: string | null = null;
  let draftAnchor: SiteAnchor | null = null;
  let activeComposer: ActiveComposerHandle | null = null;
  let pageBridge: RpcStub<SiteBridgeRpcApi> | null = null;
  let pendingScroll: { anchor: SiteAnchor; itemId: string } | null = null;
  let pendingDeepLinkThreadId: string | null = readDeepLinkedThreadId();
  let snapshotLoaded = false;

  const commentsDb = (): RpcStub<CommentsDatabaseRpcApi> =>
    serverRoot().comments({ orgId: config.orgId, siteId: config.databaseId });

  const controls = mountCommentsControls(() => setSidebarOpen(!sidebarOpen));

  const store = createCommentsStore(NS, (removedThreadId) => {
    if (activeThreadId === removedThreadId) {
      activeThreadId = null;
      sidebar.setActiveThread(null);
    }
  });

  function setSidebarOpen(open: boolean): void {
    sidebarOpen = open;
    sidebar.shellEl.classList.toggle("open", open);
    controls.setOpen(open);
    document.documentElement.style.setProperty(
      "--flamingo-comments-sidebar-width",
      open ? `${COMMENTS_SIDEBAR_WIDTH_PX}px` : "0px",
    );
    if (open) {
      void commentsDb()
        .actors()
        .then((actors) => {
          store.setDbAgents(actors);
        })
        .catch(() => {});
    }
  }

  function syncPageOverlays(): void {
    if (!pageBridge) return;
    const { highlights, markers } = buildOverlaySpecs(store, activeRoute, activeThreadId, hoveredThreadId);
    void pageBridge
      .setHighlights(OWNER_ID, highlights, draftAnchor?.type === "text" ? (draftAnchor as SiteTextAnchor) : null)
      .catch(() => {});
    void pageBridge
      .setMarkers(OWNER_ID, markers, draftAnchor?.type === "point" ? (draftAnchor as SitePointAnchor) : null)
      .catch(() => {});
  }

  function renderAll(): void {
    controls.setBadgeCount(countOpenOnRoute(store, activeRoute));
    sidebar.render();
    syncPageOverlays();
  }

  const actions = createCommentsActions({
    ns: NS,
    commentsDb,
    store,
    getActiveRoute: () => activeRoute,
    getViewerUid: () => config.viewer.uid,
    onChanged: renderAll,
    showToast: (msg) => sidebar.showToast(msg),
  });

  async function openComposer(anchor: SiteAnchor, x: number, y: number): Promise<void> {
    activeComposer?.close();
    draftAnchor = anchor;
    syncPageOverlays();

    const res = await openCommentsComposer(
      {
        hostShadow: controls.hostShadow,
        getFrame,
        sidebarOpen,
        anchor,
        route: activeRoute,
        x,
        y,
        mentions: store.getMentionCandidates(),
      },
      (handle) => {
        activeComposer = handle;
      },
    );
    activeComposer = null;
    draftAnchor = null;

    if (res?.body && res.body.trim()) {
      try {
        const created = await actions.createThread(anchor, res.body.trim());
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
    const t = store.threadsById.get(threadId);
    const tab = t && (t.data.status || "open") === "resolved" ? "resolved" : "open";
    activeThreadId = threadId;
    sidebar.setActiveThread(threadId, tab);
    setSidebarOpen(true);
    renderAll();
    sidebar.scrollToThreadCard(threadId);
  }

  function applyDeepLinkIfReady(): void {
    if (!pendingDeepLinkThreadId) return;
    const outcome = resolveDeepLink(pendingDeepLinkThreadId, store.threadsById, activeRoute, snapshotLoaded);
    if (outcome.action === "wait") return;
    pendingDeepLinkThreadId = null;
    clearDeepLinkHash();
    if (outcome.action === "clear") return;
    const { thread } = outcome;
    openThread(thread.id);
    const anchor = (thread.data.anchor as SiteAnchor | undefined) ?? { type: "page" };
    if (pageBridge) {
      void pageBridge.scrollTo(anchor, { pulse: true, itemId: thread.id }).catch(() => {});
    } else {
      pendingScroll = { anchor, itemId: thread.id };
    }
  }

  const sidebar = createCommentsSidebarView(controls.hostShadow, {
    getViewer: () => ({
      uid: config.viewer.uid,
      name: config.viewer.name,
      isOwner: Boolean(config.viewerIsOwner),
    }),
    getActiveRoute: () => activeRoute,
    getThreads: () => [...store.threadsById.values()],
    getReplies: (threadId) => store.getReplies(threadId),
    getAggregatedReactions: (targetPath) => store.aggregatedReactionsFor(targetPath),
    isDetached: (threadId) => store.detachedIds.has(threadId),
    isKnownAgentHandle: (handle) => store.isKnownAgentHandle(handle),
    getMentionCandidates: () => store.getMentionCandidates(),
    onClose: () => setSidebarOpen(false),
    onOpenPageComment: () => void openComposer({ type: "page" }, 40, 24),
    onSelectThread: (thread) => {
      activeThreadId = thread.id;
      const anchor = (thread.data.anchor as SiteAnchor | undefined) ?? { type: "page" };
      const rawThreadRoute = typeof thread.data.route === "string" && thread.data.route ? thread.data.route : "/";
      if (!isSafeCommentRoute(rawThreadRoute)) {
        sidebar.showToast("Cannot navigate to an invalid comment route.");
        syncPageOverlays();
        return;
      }
      const threadRoute = normalizeCommentRoute(rawThreadRoute);
      if (threadRoute !== activeRoute) {
        pendingScroll = { anchor, itemId: thread.id };
        navigateToRoute(threadRoute);
      } else {
        void pageBridge?.scrollTo(anchor, { pulse: true, itemId: thread.id }).catch(() => {});
      }
      syncPageOverlays();
    },
    onHoverThread: (threadId) => {
      hoveredThreadId = threadId;
      syncPageOverlays();
    },
    onSubmitReply: actions.submitReply,
    onToggleResolve: actions.toggleResolve,
    onToggleReaction: actions.toggleReaction,
    onSaveEdit: actions.saveEdit,
    onDeleteItem: actions.deleteItem,
  });

  window.addEventListener("hashchange", () => {
    const threadId = readDeepLinkedThreadId();
    if (!threadId) return;
    pendingDeepLinkThreadId = threadId;
    applyDeepLinkIfReady();
  });

  window.addEventListener("flamingo:presence", ((ev: CustomEvent<{ viewers?: PresenceViewer[] }>) => {
    if (Array.isArray(ev.detail?.viewers)) store.setPresenceViewers(ev.detail.viewers);
  }) as EventListener);

  startCommentsSync({
    orgId: config.orgId,
    databaseId: config.databaseId,
    cachePartition: config.cachePartition ?? config.viewer.uid,
    cacheVersion: config.cacheVersion,
    ns: NS,
    http,
    commentsDb,
    store,
    onSnapshotLoaded: () => {
      snapshotLoaded = true;
    },
    onRenderAll: renderAll,
    onApplyDeepLink: applyDeepLinkIfReady,
  });

  renderAll();

  const callbacks: PageBridgeCommentsConsumer = {
    onSelectionAction(ownerId, event) {
      if (ownerId !== OWNER_ID) return;
      void openComposer(event.anchor, event.x, event.y);
    },
    onVisualAction(ownerId, event) {
      if (ownerId !== OWNER_ID) return;
      void openComposer(event.anchor, event.x, event.y);
    },
    onHighlightClick(ownerId, itemId) {
      if (ownerId !== OWNER_ID) return;
      openThread(itemId);
    },
    onMarkerClick(ownerId, markerId) {
      if (ownerId !== OWNER_ID) return;
      openThread(markerId);
    },
    onMarkerHover(ownerId, markerId) {
      if (ownerId !== OWNER_ID) return;
      hoveredThreadId = markerId;
      syncPageOverlays();
    },
    onDetachedChange(ownerId, ids) {
      if (ownerId !== OWNER_ID) return;
      store.setDetachedIds(ids);
      sidebar.render();
    },
  };

  return {
    callbacks,
    attachPageBridge(bridge: RpcStub<SiteBridgeRpcApi>): void {
      pageBridge = bridge;
      void bridge.setSelectionActions(OWNER_ID, SELECTION_ACTIONS).catch(() => {});
      void bridge.setVisualActions(OWNER_ID, VISUAL_ACTIONS).catch(() => {});
      syncPageOverlays();
      if (pendingScroll) {
        const target = pendingScroll;
        pendingScroll = null;
        setTimeout(() => {
          void pageBridge?.scrollTo(target.anchor, { pulse: true, itemId: target.itemId }).catch(() => {});
        }, 80);
      }
    },

    routeChanged(route: string): void {
      activeRoute = normalizeCommentRoute(route);
      renderAll();
      applyDeepLinkIfReady();
    },

    pageUnloaded(): void {
      activeComposer?.close();
      pageBridge = null;
    },
  };
}
