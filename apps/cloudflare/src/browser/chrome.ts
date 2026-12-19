import type { PageApiStatus, PresenceViewer, ThemeAppearance } from "@flamingo/protocol";
import { createConnectionsPopover, describeApiConnection } from "./chrome/connections-popover.ts";
import {
  avatar,
  buildShareableSiteUrl,
  createCopyLinkControl,
  createMemberButton,
  createStarButton,
  el,
  renderThemeButton,
} from "./chrome/dom.ts";
import { ShellRealtime } from "./chrome/realtime.ts";
import { CHROME_HEIGHT_PX, CHROME_STYLE } from "./chrome/styles.ts";

/**
 * The Flamingo top bar of a hosted site's shell: a link back to the console, the database,
 * shareable link copy, lazy API connections status, and live presence over the realtime socket.
 */

export { buildShareableSiteUrl, CHROME_HEIGHT_PX, describeApiConnection, ShellRealtime };

type PresenceStatus = "connecting" | "live" | "offline";

export interface ChromeHandle {
  /** The page path changed: re-announce presence. */
  pageChanged(): void;
  /** Reflect an updated appearance preference on the toggle button. */
  setAppearance?(appearance: ThemeAppearance): void;
}

export function mountChrome(opts: {
  databaseName: string;
  databaseId: string;
  realtime: ShellRealtime;
  starred?: boolean;
  onToggleStar?: (nextStarred: boolean) => Promise<boolean> | boolean;
  appearancePreference?: ThemeAppearance;
  onToggleAppearance?: () => void;
  viewAsMember?: boolean;
  onToggleViewAsMember?: () => void;
  apisUrl?: string;
  onOpenApiAccess?: (apiId: string) => Promise<PageApiStatus | void>;
  onDisconnectApi?: (apiId: string) => Promise<void>;
}): ChromeHandle {
  document.documentElement.style.setProperty("--flamingo-chrome-height", `${CHROME_HEIGHT_PX}px`);

  const host = document.createElement("flamingo-chrome");
  host.style.cssText = `position:fixed;top:0;left:0;right:0;height:${CHROME_HEIGHT_PX}px;z-index:2147483000;display:block;`;
  const shadow = host.attachShadow({ mode: "open" });
  const style = el("style");
  style.textContent = CHROME_STYLE;

  const bar = el("header", "bar");
  bar.setAttribute("aria-label", "Flamingo database bar");
  const left = el("div", "left");
  const brand = el("a", "brand");
  brand.href = "/";
  brand.title = "Back to Flamingo Console";
  brand.setAttribute("aria-label", brand.title);
  brand.append(el("span", "brand-icon", "🦩"), el("span", "brand-text", "Flamingo"));
  const dbPill = el("a", "db-pill", opts.databaseName);
  dbPill.href = `/databases/${encodeURIComponent(opts.databaseId)}`;
  dbPill.title = `Inspect database: ${opts.databaseName} (${opts.databaseId})`;
  left.append(brand, el("span", "sep", "/"), dbPill);
  if (opts.onToggleStar) {
    left.append(createStarButton(opts.databaseName, Boolean(opts.starred), opts.onToggleStar));
  }

  const right = el("div", "right");
  const actionsSlot = document.createElement("slot");
  actionsSlot.name = "actions";
  const copyLink = createCopyLinkControl();
  let themeBtn: HTMLButtonElement | null = null;
  const renderThemeBtn = (mode: ThemeAppearance) => renderThemeButton(themeBtn, mode);
  if (opts.onToggleAppearance) {
    themeBtn = el("button", "theme-btn");
    themeBtn.type = "button";
    renderThemeBtn(opts.appearancePreference ?? "system");
    themeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      opts.onToggleAppearance!();
    });
  }
  const memberBtn = opts.onToggleViewAsMember
    ? createMemberButton(Boolean(opts.viewAsMember), opts.onToggleViewAsMember)
    : null;
  const presenceBtn = el("button", "presence-btn");
  presenceBtn.type = "button";
  presenceBtn.setAttribute("aria-labelledby", "presence-label");
  presenceBtn.setAttribute("aria-haspopup", "true");
  presenceBtn.setAttribute("aria-expanded", "false");
  const dot = el("span", "dot connecting");
  const avatarsEl = el("span", "avatars");
  const labelEl = el("span", "label", "Presence…");
  labelEl.id = "presence-label";
  presenceBtn.append(dot, avatarsEl, labelEl);
  const popover = el("div", "popover");

  let popOpen = false;
  const setPopOpen = (next: boolean) => {
    if (next) connections?.close();
    popOpen = next;
    popover.classList.toggle("open", popOpen);
    presenceBtn.setAttribute("aria-expanded", popOpen ? "true" : "false");
  };

  const connections =
    opts.apisUrl && opts.onOpenApiAccess
      ? createConnectionsPopover({
          apisUrl: opts.apisUrl,
          onOpenApiAccess: opts.onOpenApiAccess,
          ...(opts.onDisconnectApi ? { onDisconnectApi: opts.onDisconnectApi } : {}),
          onWillOpen: () => {
            if (popOpen) setPopOpen(false);
          },
        })
      : null;

  right.append(
    actionsSlot,
    copyLink.button,
    copyLink.liveRegion,
    ...(connections ? [connections.triggerBtn, connections.popover] : []),
    ...(memberBtn ? [memberBtn] : []),
    ...(themeBtn ? [themeBtn] : []),
    presenceBtn,
    popover,
  );
  bar.append(left, right);
  shadow.append(style, bar);
  document.body.prepend(host);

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

  const render = () => {
    dot.className = `dot ${status === "live" ? "live" : status === "connecting" ? "connecting" : ""}`;
    avatarsEl.replaceChildren();
    popover.replaceChildren();
    if (status !== "live") {
      labelEl.textContent = status === "connecting" ? "Connecting…" : "Offline";
      popover.append(el("div", "pop-title", status === "connecting" ? "Connecting to live presence…" : "Presence disconnected"));
      return;
    }
    const others = viewers.filter((v) => v.id !== selfId);
    const self = viewers.find((v) => v.id === selfId) ?? null;
    for (const v of others.slice(0, 5)) {
      const av = avatar(v);
      av.title = v.name + (v.tabs > 1 ? ` (${v.tabs} tabs)` : "");
      avatarsEl.append(av);
    }
    if (others.length > 5) {
      const extra = el("span", "avatar overflow", `+${others.length - 5}`);
      extra.title = `${others.length - 5} more viewing`;
      avatarsEl.append(extra);
    }
    labelEl.textContent =
      others.length === 0 ? "Just you" : others.length === 1 ? `${others[0]!.name} is here` : `${others.length} others here`;
    popover.append(el("div", "pop-title", `On this page (${viewers.length})`));
    for (const v of self ? [...others, self] : others) {
      const meta: string[] = [];
      if (v.id === selfId) meta.push("you");
      if (v.tabs > 1) meta.push(`${v.tabs} tabs`);
      const row = el("div", "pop-row");
      row.append(avatar(v), el("span", "pop-name", v.name), el("span", "pop-meta", meta.join(" · ")));
      popover.append(row);
    }
  };
  render();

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
  return { pageChanged: () => opts.realtime.pageChanged(), setAppearance: renderThemeBtn };
}
