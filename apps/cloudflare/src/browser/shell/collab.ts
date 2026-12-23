import type { RpcStub } from "capnweb";
import {
  RESERVED_SHELL_PRESENCE_ROOM,
  type CollabPageConfig,
  type CollabPeerOverlay,
  type CollabPointer,
  type CollabReactionBurst,
  type CollabSelection,
  type CollabViewport,
  type PresenceAgentInfo,
  type SiteBridgeRpcApi,
  type PresencePeer,
  type PresenceServerFrame,
} from "@flamingo/protocol";
import type { ShellConfig } from "../../sites/shell-config.ts";
import { colorForId } from "../chrome/dom.ts";
import type { ShellRealtime } from "../chrome/realtime.ts";
import type { PageBridgeCollabConsumer } from "./page-bridge-hub.ts";

const CURSORS_PREF_KEY = "flamingo:collab:cursors";

export interface ShellCollabState extends Record<string, unknown> {
  route: string;
  pointer?: CollabPointer | null;
  viewport?: CollabViewport | null;
  selection?: CollabSelection | null;
  chat?: { text: string; active: boolean; updatedAt: number } | null;
  following?: string | null;
}

export interface ChromeCollabPeer {
  peerId: string;
  uid: string | null;
  name: string;
  initials: string;
  route: string;
  color: string;
  agent?: PresenceAgentInfo | null;
}

export interface ChromeCollabControls {
  showCursors: boolean;
  currentRoute: string;
  followingPeerId: string | null;
  followingName: string | null;
  followingColor: string | null;
  followingAgent: PresenceAgentInfo | null;
  followersCount: number;
  peers: ChromeCollabPeer[];
  onToggleCursors: () => void;
  onToggleFollow: (peerId: string) => void;
  onStopFollowing: () => void;
  onOpenChat: () => void;
  onOpenReactions: () => void;
}

export interface ShellCollabHandle {
  readonly callbacks: PageBridgeCollabConsumer;
  attachPageBridge(bridge: RpcStub<SiteBridgeRpcApi>): void;
  needsPageBridge(): boolean;
  pageUnloaded(): void;
  routeChanged(path: string): void;
  getChromeControls(): ChromeCollabControls;
  onUiChange(listener: () => void): () => void;
}

function normalizeSiteRoute(raw: string): string {
  const clean = (raw.split(/[?#]/, 1)[0] ?? "").trim();
  if (!clean) return "/";
  const withSlash = clean.startsWith("/") ? clean : `/${clean}`;
  return withSlash.length > 1 ? withSlash.replace(/\/+$/, "") : "/";
}

function currentSiteRoute(siteBase: string): string {
  const path = location.pathname;
  if (siteBase && path.startsWith(siteBase)) {
    return normalizeSiteRoute(path.slice(siteBase.length) || "/");
  }
  return normalizeSiteRoute(path);
}

function readShowCursorsPref(): boolean {
  try {
    return localStorage.getItem(CURSORS_PREF_KEY) !== "0";
  } catch {
    return true;
  }
}

function saveShowCursorsPref(show: boolean): void {
  try {
    localStorage.setItem(CURSORS_PREF_KEY, show ? "1" : "0");
  } catch {
    // Ignore storage restrictions.
  }
}

function peerColor(peer: Pick<PresencePeer, "uid" | "peerId" | "agent">): string {
  if (peer.agent) {
    return colorForId(`${peer.uid ?? peer.peerId}:agent:${peer.agent.id}`);
  }
  return colorForId(peer.uid ?? peer.peerId);
}

/**
 * Built-in realtime collaboration controller for hosted sites (`flamingo:shell` presence room):
 * coordinates live multiplayer cursors, Follow / Spotlight mode, cursor chat, quick reactions,
 * and live text/element selection highlights between `ShellRealtime`, `PageBridge`, and `Chrome`.
 */
export function mountShellCollab(opts: {
  config: ShellConfig;
  realtime: ShellRealtime;
  navigateToRoute: (route: string) => void;
  requestPageBridge?: () => void;
}): ShellCollabHandle {
  const { config, realtime, navigateToRoute, requestPageBridge } = opts;
  const uiListeners = new Set<() => void>();
  const peers = new Map<string, PresencePeer<ShellCollabState>>();

  let selfPeerId: string | null = null;
  let joined = false;
  let pageBridge: RpcStub<SiteBridgeRpcApi> | null = null;
  let route = currentSiteRoute(config.siteBase);
  let showCursors = readShowCursorsPref();
  let followingPeerId: string | null = null;
  let reactionCounter = 0;

  let localState: ShellCollabState = {
    route,
    pointer: null,
    viewport: null,
    selection: null,
    chat: null,
    following: null,
  };

  const selfColor = colorForId(config.viewer.uid);
  const selfName = config.viewer.name?.trim() || "You";

  const notifyUi = () => {
    for (const fn of [...uiListeners]) fn();
  };

  const sendStatePatch = (patch: Partial<ShellCollabState>) => {
    localState = { ...localState, ...patch };
    if (!joined) return;
    realtime.sendFrame({
      op: "presence_state",
      room: RESERVED_SHELL_PRESENCE_ROOM,
      state: patch,
      merge: true,
    });
  };

  const joinRoom = () => {
    joined = realtime.sendFrame({
      op: "presence_join",
      room: RESERVED_SHELL_PRESENCE_ROOM,
      state: localState,
      ...(config.viewer.name ? { name: config.viewer.name } : {}),
    });
  };

  const countFollowers = (): number => {
    if (!selfPeerId) return 0;
    let count = 0;
    for (const peer of peers.values()) {
      if (peer.peerId !== selfPeerId && peer.state?.following === selfPeerId) {
        count += 1;
      }
    }
    return count;
  };

  const sameRouteOtherPeers = (): PresencePeer<ShellCollabState>[] => {
    const out: PresencePeer<ShellCollabState>[] = [];
    for (const peer of peers.values()) {
      if (peer.peerId === selfPeerId) continue;
      if (normalizeSiteRoute(typeof peer.state?.route === "string" ? peer.state.route : "/") !== route) {
        continue;
      }
      out.push(peer);
    }
    return out;
  };

  const buildPageConfig = (): CollabPageConfig => {
    const othersHere = sameRouteOtherPeers();
    const followers = countFollowers();
    const leader = followingPeerId ? (peers.get(followingPeerId) ?? null) : null;
    return {
      enabled: true,
      broadcasting: (showCursors && othersHere.length > 0) || followers > 0,
      showOverlays: showCursors,
      selfColor,
      selfName,
      following: leader
        ? {
            peerId: leader.peerId,
            name: leader.name,
            color: peerColor(leader),
            ...(leader.agent ? { agent: leader.agent } : {}),
          }
        : null,
    };
  };

  const buildPeerOverlays = (): CollabPeerOverlay[] =>
    sameRouteOtherPeers().map((peer) => ({
      peerId: peer.peerId,
      uid: peer.uid,
      name: peer.name,
      initials: peer.initials,
      color: peerColor(peer),
      ...(peer.agent ? { agent: peer.agent } : {}),
      pointer: peer.state?.pointer ?? null,
      selection: peer.state?.selection ?? null,
      chat: peer.state?.chat ?? null,
      updatedAt: peer.updatedAt,
    }));

  const pushToPageBridge = () => {
    const cfg = buildPageConfig();
    if (!pageBridge) {
      if (cfg.broadcasting || cfg.following) requestPageBridge?.();
      return;
    }
    void pageBridge.setCollabConfig(cfg).catch(() => {});
    void pageBridge.setCollabPeers(buildPeerOverlays()).catch(() => {});
  };

  const syncFollowLeader = (leader: PresencePeer<ShellCollabState>) => {
    const leaderRoute = normalizeSiteRoute(typeof leader.state?.route === "string" ? leader.state.route : "/");
    if (leaderRoute !== route) {
      navigateToRoute(leaderRoute);
      return;
    }
    if (leader.state?.viewport && pageBridge) {
      void pageBridge.followViewport(leader.state.viewport).catch(() => {});
    }
  };

  const stopFollowing = () => {
    if (!followingPeerId) return;
    followingPeerId = null;
    sendStatePatch({ following: null });
    pushToPageBridge();
    notifyUi();
  };

  const startFollowing = (peerId: string) => {
    if (peerId === selfPeerId) return;
    const leader = peers.get(peerId);
    if (!leader) return;
    followingPeerId = peerId;
    sendStatePatch({ following: peerId });
    pushToPageBridge();
    notifyUi();
    syncFollowLeader(leader);
  };

  const handleRoomFrame = (frame: PresenceServerFrame) => {
    if (frame.op === "error") {
      if (frame.room === RESERVED_SHELL_PRESENCE_ROOM) joined = false;
      return;
    }
    if (frame.room !== RESERVED_SHELL_PRESENCE_ROOM) return;

    if (frame.op === "presence_snapshot") {
      joined = true;
      selfPeerId = frame.selfPeerId;
      peers.clear();
      for (const peer of frame.peers) {
        peers.set(peer.peerId, peer as PresencePeer<ShellCollabState>);
      }
      if (followingPeerId && !peers.has(followingPeerId)) {
        followingPeerId = null;
        localState = { ...localState, following: null };
      }
      pushToPageBridge();
      notifyUi();
      return;
    }

    if (frame.op === "presence_peer_joined") {
      peers.set(frame.peer.peerId, frame.peer as PresencePeer<ShellCollabState>);
      pushToPageBridge();
      notifyUi();
      return;
    }

    if (frame.op === "presence_peer_updated") {
      const existing = peers.get(frame.peerId);
      if (!existing) return;
      const nextState = (
        frame.merge ? { ...existing.state, ...frame.state } : { ...frame.state }
      ) as ShellCollabState;
      const updated: PresencePeer<ShellCollabState> = {
        ...existing,
        state: nextState,
        updatedAt: frame.updatedAt,
      };
      peers.set(frame.peerId, updated);
      pushToPageBridge();
      if (followingPeerId === frame.peerId) {
        syncFollowLeader(updated);
      }
      if ("route" in frame.state || "following" in frame.state) {
        notifyUi();
      }
      return;
    }

    if (frame.op === "presence_peer_left") {
      const removed = peers.delete(frame.peerId);
      if (followingPeerId === frame.peerId) {
        followingPeerId = null;
        sendStatePatch({ following: null });
      }
      if (removed) {
        pushToPageBridge();
        notifyUi();
      }
      return;
    }

    if (frame.op === "presence_event" && frame.event === "reaction") {
      const payload = frame.payload as
        | { emoji?: unknown; x?: unknown; y?: unknown; rx?: unknown; route?: unknown }
        | undefined;
      if (!payload || typeof payload.emoji !== "string") return;
      const eventRoute = normalizeSiteRoute(typeof payload.route === "string" ? payload.route : "/");
      if (eventRoute !== route) return;
      const senderPeer = peers.get(frame.peerId);
      const reactionAgent = frame.agent ?? senderPeer?.agent ?? null;
      const burst: CollabReactionBurst = {
        id: `rx_${++reactionCounter}`,
        peerId: frame.peerId,
        name: frame.name,
        color: peerColor({ uid: frame.uid, peerId: frame.peerId, agent: reactionAgent }),
        ...(reactionAgent ? { agent: reactionAgent } : {}),
        emoji: payload.emoji.slice(0, 8),
        x: typeof payload.x === "number" ? payload.x : 0,
        y: typeof payload.y === "number" ? payload.y : 0,
        rx: typeof payload.rx === "number" ? payload.rx : 0.5,
      };
      void pageBridge?.showCollabReaction(burst).catch(() => {});
    }
  };

  realtime.onRoomFrame = handleRoomFrame;
  realtime.onSocketOpen = () => joinRoom();
  realtime.onSocketClose = () => {
    joined = false;
    peers.clear();
    if (followingPeerId) followingPeerId = null;
    pushToPageBridge();
    notifyUi();
  };
  if (realtime.isOpen) {
    joinRoom();
  }

  const callbacks: PageBridgeCollabConsumer = {
    onCollabPointer(pointer) {
      sendStatePatch({ pointer });
    },
    onCollabViewport(viewport) {
      sendStatePatch({ viewport });
    },
    onCollabSelection(selection) {
      sendStatePatch({ selection });
    },
    onCollabChat(chat) {
      sendStatePatch({
        chat: chat ? { text: chat.text, active: chat.active, updatedAt: Date.now() } : null,
      });
    },
    onCollabReaction(reaction) {
      const burst: CollabReactionBurst = {
        id: `rx_${++reactionCounter}`,
        peerId: selfPeerId ?? "self",
        name: selfName,
        color: selfColor,
        emoji: reaction.emoji.slice(0, 8),
        x: reaction.x,
        y: reaction.y,
        rx: reaction.rx,
      };
      void pageBridge?.showCollabReaction(burst).catch(() => {});
      if (joined) {
        realtime.sendFrame({
          op: "presence_broadcast",
          room: RESERVED_SHELL_PRESENCE_ROOM,
          event: "reaction",
          payload: {
            emoji: burst.emoji,
            x: reaction.x,
            y: reaction.y,
            rx: reaction.rx,
            route,
          },
        });
      }
    },
    onCollabFollowCancel() {
      stopFollowing();
    },
  };

  const getChromeControls = (): ChromeCollabControls => {
    const leader = followingPeerId ? (peers.get(followingPeerId) ?? null) : null;
    const peerList: ChromeCollabPeer[] = [...peers.values()]
      .filter((peer) => peer.peerId !== selfPeerId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((peer) => ({
        peerId: peer.peerId,
        uid: peer.uid,
        name: peer.name,
        initials: peer.initials,
        route: normalizeSiteRoute(typeof peer.state?.route === "string" ? peer.state.route : "/"),
        color: peerColor(peer),
        ...(peer.agent ? { agent: peer.agent } : {}),
      }));
    return {
      showCursors,
      currentRoute: route,
      followingPeerId: leader ? leader.peerId : null,
      followingName: leader ? leader.name : null,
      followingColor: leader ? peerColor(leader) : null,
      followingAgent: leader?.agent ?? null,
      followersCount: countFollowers(),
      peers: peerList,
      onToggleCursors: () => {
        showCursors = !showCursors;
        saveShowCursorsPref(showCursors);
        if (!showCursors) {
          sendStatePatch({ pointer: null, selection: null });
        }
        pushToPageBridge();
        notifyUi();
      },
      onToggleFollow: (peerId) => {
        if (followingPeerId === peerId) stopFollowing();
        else startFollowing(peerId);
      },
      onStopFollowing: stopFollowing,
      onOpenChat: () => {
        if (!pageBridge) requestPageBridge?.();
        void pageBridge?.openCollabChat().catch(() => {});
      },
      onOpenReactions: () => {
        if (!pageBridge) requestPageBridge?.();
        void pageBridge?.openCollabReactions().catch(() => {});
      },
    };
  };

  return {
    callbacks,
    attachPageBridge(bridge) {
      pageBridge = bridge;
      pushToPageBridge();
      const leader = followingPeerId ? (peers.get(followingPeerId) ?? null) : null;
      if (leader) syncFollowLeader(leader);
    },
    needsPageBridge() {
      const cfg = buildPageConfig();
      return cfg.broadcasting || Boolean(cfg.following);
    },
    pageUnloaded() {
      pageBridge = null;
      sendStatePatch({ pointer: null, selection: null, chat: null });
    },
    routeChanged(path) {
      const nextRoute = normalizeSiteRoute(path);
      if (nextRoute === route) return;
      route = nextRoute;
      sendStatePatch({ route, pointer: null, selection: null });
      pushToPageBridge();
      notifyUi();
    },
    getChromeControls,
    onUiChange(listener) {
      uiListeners.add(listener);
      return () => {
        uiListeners.delete(listener);
      };
    },
  };
}
