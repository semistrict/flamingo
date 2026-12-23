import type { PresenceViewer, SiteApiStatus, ThemeAppearance } from "@flamingo/protocol";
import { createPageMenuPopover, describeApiConnection } from "./chrome/connections-popover.ts";
import {
  appendNodes,
  avatar,
  buildShareableSiteUrl,
  createCopyLinkControl,
  createMemberBannerPill,
  createStarButton,
  el,
  formatAgentControllerFull,
  formatAgentControllerShort,
} from "./chrome/dom.ts";
import { ShellRealtime } from "./chrome/realtime.ts";
import { CHROME_HEIGHT_PX, CHROME_PILL_HEIGHT_PX, CHROME_STYLE } from "./chrome/styles.ts";
import type { ChromeCollabControls, ChromeCollabPeer } from "./shell/collab.ts";

/**
 * The Flamingo top bar of a hosted site's shell: console link, database pill, star toggle,
 * comments slot, active member preview indicator, link copy, live presence, and unified Page Menu,
 * with scroll-to-collapse and pin-open guards.
 */

export { buildShareableSiteUrl, CHROME_HEIGHT_PX, CHROME_PILL_HEIGHT_PX, describeApiConnection, ShellRealtime };

/** Ignore incoming collapse requests briefly after any reveal/expand so hostile page JS cannot snap the bar shut. */
export const CHROME_EXPAND_COOLDOWN_MS = 1_500;

type PresenceStatus = "connecting" | "live" | "offline";

export interface ChromeHandle {
  /** The page path changed: re-announce presence and expand the top bar. */
  pageChanged(): void;
  /** Reflect an updated appearance preference in the Page Menu. */
  setAppearance?(appearance: ThemeAppearance): void;
  /** Collapse or expand the top bar (honoring active pin-open guards). */
  setCollapsed(collapsed: boolean): void;
  /** Pin the top bar open for a named reason (e.g. "comments", "access-modal"). */
  setPinned(reason: string, pinned: boolean): void;
  /** Whether the top bar is currently collapsed. */
  isCollapsed(): boolean;
}

export interface MountChromeOptions {
  databaseName: string;
  databaseId: string;
  realtime: ShellRealtime;
  collab?: {
    getChromeControls(): ChromeCollabControls;
    onUiChange(listener: () => void): () => void;
  } | null;
  starred?: boolean;
  onToggleStar?: (nextStarred: boolean) => Promise<boolean> | boolean;
  appearancePreference?: ThemeAppearance;
  onSetAppearance?: (appearance: ThemeAppearance) => void;
  onToggleAppearance?: () => void;
  viewAsMember?: boolean;
  onToggleViewAsMember?: () => void;
  apisUrl?: string;
  onOpenApiAccess?: (apiId: string) => Promise<SiteApiStatus | void>;
  onDisconnectApi?: (apiId: string) => Promise<void>;
  onCollapsedChange?: (collapsed: boolean) => void;
  fetcher?: typeof fetch;
}

export function mountChrome(opts: MountChromeOptions): ChromeHandle {
  document.documentElement.style.setProperty("--flamingo-chrome-height", `${CHROME_HEIGHT_PX}px`);

  const host = document.createElement("flamingo-chrome");
  host.style.cssText = `position:fixed;top:0;left:0;right:0;height:${CHROME_HEIGHT_PX}px;z-index:2147483000;display:block;pointer-events:none;`;
  const shadow = host.attachShadow({ mode: "open" });
  const style = el("style");
  style.textContent = CHROME_STYLE;

  const revealStrip = el("div", "reveal-strip");
  revealStrip.setAttribute("aria-hidden", "true");

  const bar = el("header", "bar");
  bar.setAttribute("aria-label", "Flamingo site bar");

  const left = el("div", "left");
  const brand = el("a", "brand");
  brand.href = "/console";
  brand.title = "Back to Flamingo Console";
  brand.setAttribute("aria-label", brand.title);
  appendNodes(brand, el("span", "brand-icon", "🦩"), el("span", "brand-text", "Flamingo"));

  const dbPill = el("a", "db-pill");
  dbPill.href = `/console/sites/${encodeURIComponent(opts.databaseId)}`;
  dbPill.title = `Inspect site: ${opts.databaseName} (${opts.databaseId})`;
  appendNodes(dbPill, el("span", "db-pill-text", opts.databaseName));

  appendNodes(left, brand, el("span", "sep", "/"), dbPill);
  if (opts.onToggleStar) {
    appendNodes(left, createStarButton(opts.databaseName, Boolean(opts.starred), opts.onToggleStar));
  }

  const right = el("div", "right");
  const actionsSlot = document.createElement("slot");
  actionsSlot.name = "actions";

  // Show the amber member preview banner ONLY while `viewAsMember === true`.
  const memberBannerPill =
    opts.viewAsMember && opts.onToggleViewAsMember ? createMemberBannerPill(opts.onToggleViewAsMember) : null;

  const followingPill = el("button", "following-pill");
  followingPill.type = "button";
  const followingDot = el("span", "following-pill-dot");
  followingDot.setAttribute("aria-hidden", "true");
  const followingLabel = el("span", "following-pill-label", "");
  appendNodes(followingPill, followingDot, followingLabel);

  const copyLink = createCopyLinkControl();

  const presenceBtn = el("button", "presence-btn");
  presenceBtn.type = "button";
  presenceBtn.setAttribute("aria-labelledby", "presence-label");
  presenceBtn.setAttribute("aria-haspopup", "true");
  presenceBtn.setAttribute("aria-expanded", "false");
  const dot = el("span", "dot connecting");
  const avatarsEl = el("span", "avatars");
  const labelEl = el("span", "label", "Presence…");
  labelEl.id = "presence-label";
  appendNodes(presenceBtn, dot, avatarsEl, labelEl);
  const popover = el("div", "popover");

  let collapsed = false;
  let expandCooldownUntil = 0;
  const pins = new Set<string>();
  if (opts.viewAsMember) pins.add("view-as-member");

  const startExpandCooldown = () => {
    expandCooldownUntil = Math.max(expandCooldownUntil, Date.now() + CHROME_EXPAND_COOLDOWN_MS);
  };

  const applyCollapsed = (next: boolean) => {
    if (next === collapsed) return;
    collapsed = next;
    if (!collapsed) startExpandCooldown();
    host.classList.toggle("collapsed", collapsed);
    bar.classList.toggle("collapsed", collapsed);
    revealStrip.classList.toggle("active", collapsed);
    document.documentElement.style.setProperty(
      "--flamingo-chrome-height",
      collapsed ? "0px" : `${CHROME_HEIGHT_PX}px`,
    );
    opts.onCollapsedChange?.(collapsed);
  };

  const setPinned = (reason: string, pinned: boolean) => {
    if (reason === "view-as-member" && opts.viewAsMember && !pinned) return;
    if (pinned) {
      pins.add(reason);
      applyCollapsed(false);
    } else {
      pins.delete(reason);
    }
  };

  const setCollapsed = (next: boolean) => {
    if (next && (pins.size > 0 || Date.now() < expandCooldownUntil)) {
      applyCollapsed(false);
      return;
    }
    applyCollapsed(next);
  };

  let popOpen = false;
  const setPopOpen = (next: boolean) => {
    if (next === popOpen) return;
    if (next) pageMenu?.close();
    popOpen = next;
    popover.classList.toggle("open", popOpen);
    presenceBtn.setAttribute("aria-expanded", popOpen ? "true" : "false");
    setPinned("presence", popOpen);
    if (!popOpen) startExpandCooldown();
  };

  const hasMenuSections = Boolean(
    opts.onSetAppearance ||
      opts.onToggleAppearance ||
      (opts.apisUrl && opts.onOpenApiAccess) ||
      opts.onToggleViewAsMember,
  );
  const pageMenu = hasMenuSections
    ? createPageMenuPopover({
        databaseId: opts.databaseId,
        ...(opts.appearancePreference ? { appearancePreference: opts.appearancePreference } : {}),
        ...(opts.onSetAppearance ? { onSetAppearance: opts.onSetAppearance } : {}),
        ...(opts.onToggleAppearance ? { onToggleAppearance: opts.onToggleAppearance } : {}),
        ...(opts.viewAsMember !== undefined ? { viewAsMember: opts.viewAsMember } : {}),
        ...(opts.onToggleViewAsMember ? { onToggleViewAsMember: opts.onToggleViewAsMember } : {}),
        ...(opts.apisUrl ? { apisUrl: opts.apisUrl } : {}),
        ...(opts.onOpenApiAccess ? { onOpenApiAccess: opts.onOpenApiAccess } : {}),
        ...(opts.onDisconnectApi ? { onDisconnectApi: opts.onDisconnectApi } : {}),
        ...(opts.fetcher ? { fetcher: opts.fetcher } : {}),
        onWillOpen: () => {
          if (popOpen) setPopOpen(false);
        },
        onOpenChange: (open) => {
          setPinned("menu", open);
          if (!open) startExpandCooldown();
        },
      })
    : null;

  appendNodes(
    right,
    actionsSlot,
    ...(memberBannerPill ? [memberBannerPill] : []),
    followingPill,
    copyLink.button,
    copyLink.liveRegion,
    presenceBtn,
    popover,
    ...(pageMenu ? [pageMenu.triggerBtn, pageMenu.popover] : []),
  );
  appendNodes(bar, left, right);
  appendNodes(shadow, style, revealStrip, bar);
  document.body.insertBefore(host, document.body.firstChild);

  const reveal = () => {
    startExpandCooldown();
    setCollapsed(false);
  };
  revealStrip.addEventListener("mouseenter", reveal);
  revealStrip.addEventListener("pointerdown", reveal);
  revealStrip.addEventListener("click", reveal);

  host.addEventListener("focusin", () => setPinned("focus", true));
  host.addEventListener("focusout", (ev) => {
    const nextTarget = (ev as FocusEvent).relatedTarget as Node | null;
    const stillInside =
      nextTarget !== null &&
      ((typeof host.contains === "function" && host.contains(nextTarget)) ||
        (typeof shadow.contains === "function" && shadow.contains(nextTarget)));
    if (!stillInside) setPinned("focus", false);
  });
  host.addEventListener("flamingo:chrome-pin", (ev) => {
    const detail = (ev as CustomEvent<{ key?: unknown; pinned?: unknown }>).detail;
    if (detail && typeof detail.key === "string") {
      setPinned(detail.key, Boolean(detail.pinned));
    }
  });

  presenceBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    setPopOpen(!popOpen);
  });
  popover.addEventListener("click", (ev) => ev.stopPropagation());
  document.addEventListener("click", () => {
    if (popOpen) setPopOpen(false);
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && popOpen) {
      ev.preventDefault();
      setPopOpen(false);
      presenceBtn.focus();
    }
  });

  let viewers: PresenceViewer[] = [];
  let selfId: string | null = null;
  let status: PresenceStatus = "connecting";

  followingPill.addEventListener("click", (ev) => {
    ev.stopPropagation();
    opts.collab?.getChromeControls().onStopFollowing();
  });

  const viewerMatchesPeer = (v: PresenceViewer, p: ChromeCollabPeer): boolean => {
    const vAgentId = v.agent?.id ?? null;
    const pAgentId = p.agent?.id ?? null;
    if (vAgentId !== pAgentId) return false;
    if (v.uid && p.uid) return v.uid === p.uid;
    return v.id === p.peerId;
  };

  const render = () => {
    dot.className = `dot ${status === "live" ? "live" : status === "connecting" ? "connecting" : ""}`;
    avatarsEl.replaceChildren();
    popover.replaceChildren();
    const collab = opts.collab?.getChromeControls() ?? null;
    const hasFollowing = Boolean(collab?.followingName && collab.followingColor);
    followingPill.classList.toggle("active", hasFollowing);
    if (hasFollowing && collab?.followingName && collab.followingColor) {
      followingPill.style.setProperty("--follow-color", collab.followingColor);
      if (collab.followingAgent) {
        const shortAttr = formatAgentControllerShort(collab.followingAgent);
        const fullAttr = formatAgentControllerFull(collab.followingAgent);
        followingPill.title = `Following agent ${collab.followingName} (${fullAttr}). Click to stop.`;
        followingLabel.textContent = `Following ${collab.followingName} (Agent · ${shortAttr}) · Stop`;
      } else {
        followingPill.title = `Following ${collab.followingName}. Click to stop.`;
        followingLabel.textContent = `Following ${collab.followingName} · Stop`;
      }
      setPinned("following", true);
    } else if (collab) {
      setPinned("following", false);
    }

    if (status !== "live") {
      labelEl.textContent = status === "connecting" ? "Connecting…" : "Offline";
      appendNodes(popover, el("div", "pop-title", status === "connecting" ? "Connecting to live presence…" : "Presence disconnected"));
      return;
    }

    // Merge headless/SDK peers in `flamingo:shell` (such as participating agents) that did not
    // send a separate browser-shell `op: "presence"` frame so they appear in the top bar and popover.
    const extraViewers = new Map<string, PresenceViewer>();
    if (collab) {
      for (const peer of collab.peers) {
        if (viewers.some((v) => viewerMatchesPeer(v, peer))) continue;
        const syntheticId = peer.agent
          ? `${peer.uid ?? peer.peerId}:agent:${peer.agent.id}`
          : (peer.uid ?? peer.peerId);
        const existing = extraViewers.get(syntheticId);
        if (existing) {
          existing.tabs += 1;
        } else {
          extraViewers.set(syntheticId, {
            id: syntheticId,
            uid: peer.uid,
            name: peer.name,
            initials: peer.initials,
            page: peer.route,
            joinedAt: 0,
            tabs: 1,
            ...(peer.agent
              ? { principalType: peer.agent.kind === "runtime" ? "agent" : "user", agent: peer.agent }
              : {}),
          });
        }
      }
    }
    const allViewers = [...viewers, ...extraViewers.values()];
    const others = allViewers.filter((v) => v.id !== selfId);
    const self = allViewers.find((v) => v.id === selfId) ?? null;

    for (const v of others.slice(0, 5)) {
      const matchingPeer = collab ? (collab.peers.find((p) => viewerMatchesPeer(v, p)) ?? null) : null;
      const av = avatar(v, matchingPeer?.color);
      const tabSuffix = v.tabs > 1 ? ` (${v.tabs} tabs)` : "";
      av.title = v.agent
        ? `${v.name} (Agent · ${formatAgentControllerFull(v.agent)})${tabSuffix}`
        : `${v.name}${tabSuffix}`;
      appendNodes(avatarsEl, av);
    }
    if (others.length > 5) {
      const extra = el("span", "avatar overflow", `+${others.length - 5}`);
      extra.title = `${others.length - 5} more viewing`;
      appendNodes(avatarsEl, extra);
    }
    if (others.length === 0) {
      labelEl.textContent = "Just you";
    } else if (others.length === 1) {
      const single = others[0]!;
      labelEl.textContent = single.agent
        ? `${single.name} (${formatAgentControllerShort(single.agent)})`
        : `${single.name} is here`;
    } else {
      labelEl.textContent = `${others.length} others here`;
    }

    appendNodes(popover, el("div", "pop-title", `On this page (${allViewers.length})`));
    for (const v of self ? [...others, self] : others) {
      const meta: string[] = [];
      if (v.id === selfId) meta.push("you");
      if (v.tabs > 1) meta.push(`${v.tabs} tabs`);
      const row = el("div", v.agent ? "pop-row is-agent" : "pop-row");
      const matchingPeer =
        collab && v.id !== selfId
          ? (collab.peers.find((p) => viewerMatchesPeer(v, p)) ?? null)
          : null;
      if (v.agent) {
        const identity = el("div", "pop-identity");
        const nameRow = el("div", "pop-name-row");
        appendNodes(nameRow, el("span", "pop-name", v.name), el("span", "pop-agent-badge", "Agent"));
        const controllerLine = el("span", "pop-controller", formatAgentControllerFull(v.agent));
        controllerLine.title = controllerLine.textContent;
        appendNodes(identity, nameRow, controllerLine);
        appendNodes(row, avatar(v, matchingPeer?.color), identity);
      } else {
        appendNodes(row, avatar(v, matchingPeer?.color), el("span", "pop-name", v.name));
      }
      if (matchingPeer && matchingPeer.route !== collab!.currentRoute) {
        const routeEl = el("span", "pop-route", matchingPeer.route);
        routeEl.title = matchingPeer.route;
        appendNodes(row, routeEl);
      }
      if (meta.length > 0) {
        appendNodes(row, el("span", "pop-meta", meta.join(" · ")));
      }
      if (matchingPeer && collab) {
        const isFollowing = collab.followingPeerId === matchingPeer.peerId;
        const followBtn = el("button", isFollowing ? "pop-follow-btn active" : "pop-follow-btn", isFollowing ? "Following" : "Follow");
        followBtn.type = "button";
        followBtn.style.setProperty("--follow-color", matchingPeer.color);
        followBtn.setAttribute("aria-pressed", isFollowing ? "true" : "false");
        followBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          collab.onToggleFollow(matchingPeer.peerId);
          setPopOpen(false);
        });
        appendNodes(row, followBtn);
      }
      appendNodes(popover, row);
    }

    if (collab) {
      const section = el("div", "pop-collab-section");
      if (collab.followersCount > 0) {
        appendNodes(
          section,
          el(
            "div",
            "pop-followers-note",
            collab.followersCount === 1 ? "1 teammate is following you" : `${collab.followersCount} teammates are following you`,
          ),
        );
      }
      const toggleRow = el("button", "pop-collab-toggle");
      toggleRow.type = "button";
      toggleRow.setAttribute("role", "switch");
      toggleRow.setAttribute("aria-checked", collab.showCursors ? "true" : "false");
      const sw = el("span", collab.showCursors ? "pop-collab-switch on" : "pop-collab-switch");
      appendNodes(sw, el("span", "pop-collab-thumb"));
      appendNodes(toggleRow, el("span", undefined, "Live cursors"), sw);
      toggleRow.addEventListener("click", (ev) => {
        ev.stopPropagation();
        collab.onToggleCursors();
      });

      const actions = el("div", "pop-collab-actions");
      const chatBtn = el("button", "pop-collab-btn");
      chatBtn.type = "button";
      appendNodes(chatBtn, el("span", undefined, "Cursor chat"), el("span", "pop-kbd", "/"));
      chatBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        setPopOpen(false);
        collab.onOpenChat();
      });
      const reactBtn = el("button", "pop-collab-btn");
      reactBtn.type = "button";
      appendNodes(reactBtn, el("span", undefined, "React"), el("span", "pop-kbd", "E"));
      reactBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        setPopOpen(false);
        collab.onOpenReactions();
      });
      appendNodes(actions, chatBtn, reactBtn);
      appendNodes(section, toggleRow, actions);
      appendNodes(popover, section);
    }
  };
  render();
  opts.collab?.onUiChange(() => render());

  opts.realtime.onPresence = (next) => {
    if (typeof next === "string") {
      status = next;
    } else {
      status = "live";
      viewers = next.viewers;
      selfId = next.selfId;
      window.dispatchEvent(new CustomEvent("flamingo:presence", { detail: { viewers, selfId } }));
    }
    render();
  };

  return {
    pageChanged: () => {
      startExpandCooldown();
      setCollapsed(false);
      opts.realtime.pageChanged();
    },
    setAppearance: (mode) => pageMenu?.setAppearance(mode),
    setCollapsed,
    setPinned,
    isCollapsed: () => collapsed,
  };
}
