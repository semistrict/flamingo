import type { PresenceViewer, ThemeAppearance } from "@flamingo/protocol";

/**
 * The Flamingo top bar of a hosted site's shell: a link back to the console, the database, and
 * live presence (who else is viewing which page) over the database's realtime socket.
 */

export const CHROME_HEIGHT_PX = 40;

const PALETTE = ["#f472b6", "#38bdf8", "#34d399", "#fbbf24", "#a78bfa", "#fb7185", "#2dd4bf", "#818cf8"];

const STYLE = `
  :host {
    all: initial;
    color-scheme: inherit;
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    height: 40px;
    z-index: 2147483000;
    font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif);
    font-size: 13px;
    line-height: 1;
    color: var(--foreground, #f4f4f8);
  }
  * { box-sizing: border-box; }
  .bar {
    height: 40px;
    width: 100%;
    padding: 0 max(14px, env(safe-area-inset-right)) 0 max(14px, env(safe-area-inset-left));
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    background: color-mix(in oklch, var(--background, #0f101a) 94%, transparent);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--border, rgba(255, 255, 255, 0.1));
    box-shadow: 0 1px 10px rgba(0, 0, 0, 0.18);
  }
  .left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--foreground, #f4f4f8);
    text-decoration: none;
    font-weight: 600;
    letter-spacing: -0.01em;
    padding: 5px 8px;
    border-radius: min(var(--radius, 7px), 8px);
    transition: background 120ms ease, color 120ms ease;
    white-space: nowrap;
  }
  .brand:hover {
    background: color-mix(in oklch, var(--foreground, #ffffff) 8%, transparent);
    color: var(--foreground, #ffffff);
  }
  .brand-icon {
    font-size: 15px;
    line-height: 1;
  }
  .sep {
    color: color-mix(in oklch, var(--foreground, #ffffff) 30%, transparent);
    user-select: none;
  }
  .db-pill {
    display: block;
    min-width: 0;
    max-width: 260px;
    padding: 4px 9px;
    border-radius: 999px;
    background: color-mix(in oklch, var(--primary, #ff6b9d) 14%, transparent);
    border: 1px solid color-mix(in oklch, var(--primary, #ff6b9d) 36%, transparent);
    color: color-mix(in oklch, var(--primary, #ff6b9d) 78%, var(--foreground, #ffffff));
    font-weight: 500;
    font-size: 12px;
    text-decoration: none;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    transition: background 120ms ease, border-color 120ms ease;
  }
  .db-pill:hover {
    background: color-mix(in oklch, var(--primary, #ff6b9d) 24%, transparent);
    border-color: color-mix(in oklch, var(--primary, #ff6b9d) 55%, transparent);
  }
  .star-btn {
    all: unset;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border-radius: 7px;
    color: var(--muted-foreground, #8b90ad);
    font-size: 14px;
    line-height: 1;
    cursor: pointer;
    flex-shrink: 0;
    transition: background 120ms ease, color 120ms ease;
  }
  .star-btn:hover {
    background: color-mix(in oklch, var(--foreground, #ffffff) 8%, transparent);
    color: color-mix(in oklch, var(--warning, #d97706) 75%, var(--foreground, #ffffff));
    color: light-dark(#b45309, #fbbf24);
  }
  .star-btn.starred {
    color: color-mix(in oklch, var(--warning, #d97706) 75%, var(--foreground, #ffffff));
    color: light-dark(#b45309, #fbbf24);
  }
  .right {
    position: relative;
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
  }
  .presence-btn {
    all: unset;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 4px 9px;
    border-radius: 999px;
    background: color-mix(in oklch, var(--foreground, #ffffff) 5%, transparent);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.1));
    color: var(--foreground, #d4d6e4);
    cursor: pointer;
    transition: background 120ms ease, border-color 120ms ease;
  }
  .presence-btn:hover,
  .theme-btn:hover,
  .member-btn:hover {
    background: color-mix(in oklch, var(--foreground, #ffffff) 10%, transparent);
    border-color: color-mix(in oklch, var(--foreground, #ffffff) 22%, transparent);
  }
  .theme-btn,
  .member-btn {
    all: unset;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 9px;
    border-radius: 999px;
    background: color-mix(in oklch, var(--foreground, #ffffff) 5%, transparent);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.1));
    color: var(--foreground, #d4d6e4);
    font-size: 12px;
    cursor: pointer;
    white-space: nowrap;
    transition: background 120ms ease, border-color 120ms ease;
  }
  .member-btn.active {
    background: color-mix(in oklch, var(--warning, #fbbf24) 18%, transparent);
    border-color: color-mix(in oklch, var(--warning, #fbbf24) 48%, transparent);
    color: var(--warning, #fde68a);
  }
  .avatars {
    display: inline-flex;
    align-items: center;
  }
  .avatar {
    position: relative;
    width: 22px;
    height: 22px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    font-weight: 700;
    color: #0b0c14;
    border: 2px solid var(--background, #0f101a);
    margin-left: -6px;
    user-select: none;
    letter-spacing: -0.02em;
  }
  .avatar:first-child {
    margin-left: 0;
  }
  .avatar.overflow {
    background: var(--secondary, #2b2d42);
    color: var(--secondary-foreground, #e4e6f0);
    font-size: 9px;
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: var(--muted-foreground, #6b7280);
    flex-shrink: 0;
  }
  .dot.live {
    background: var(--success, #34d399);
    box-shadow: 0 0 0 2px color-mix(in oklch, var(--success, #34d399) 24%, transparent);
  }
  .dot.connecting {
    background: var(--warning, #fbbf24);
  }
  .label {
    font-size: 12px;
    color: var(--foreground, #d4d6e4);
    white-space: nowrap;
  }
  .popover {
    position: absolute;
    top: 34px;
    right: 0;
    min-width: 220px;
    max-width: min(290px, calc(100vw - 24px));
    background: var(--popover, #141624);
    color: var(--popover-foreground, #f4f4f8);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.14));
    border-radius: min(var(--radius, 10px), 12px);
    box-shadow: 0 12px 28px rgba(0, 0, 0, 0.35);
    padding: 8px;
    display: none;
    flex-direction: column;
    gap: 4px;
  }
  .popover.open {
    display: flex;
  }
  .pop-title {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted-foreground, #8b90ad);
    padding: 4px 6px 6px;
    border-bottom: 1px solid var(--border, rgba(255, 255, 255, 0.08));
    margin-bottom: 2px;
  }
  .pop-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 6px;
    border-radius: 6px;
  }
  .pop-row .avatar {
    margin-left: 0;
    border-color: var(--popover, #141624);
  }
  .pop-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    color: var(--popover-foreground, #f4f4f8);
  }
  .pop-meta {
    font-size: 11px;
    color: var(--muted-foreground, #8b90ad);
    white-space: nowrap;
  }
  @media (max-width: 720px) {
    .brand-text, .avatars, .label { display: none; }
    .right { gap: 6px; }
    .presence-btn { padding: 8px; }
  }
  @media (max-width: 620px) {
    .theme-text { display: none; }
  }
  @media (max-width: 520px) {
    .bar {
      padding: 0 max(10px, env(safe-area-inset-right)) 0 max(10px, env(safe-area-inset-left));
      gap: 8px;
    }
    .brand {
      padding: 4px 6px;
    }
    .sep, .member-prefix { display: none; }
    .member-btn { text-transform: capitalize; }
    .db-pill { padding: 4px 6px; }
    .theme-btn, .member-btn { padding: 4px 6px; }
    .left { flex: 1; container-type: inline-size; }
  }
  @container (max-width: 94px) {
    .sep, .db-pill { display: none; }
  }
`;

type PresenceStatus = "connecting" | "live" | "offline";

export interface ChromeHandle {
  /** The page path changed: re-announce presence. */
  pageChanged(): void;
  /** Reflect an updated appearance preference on the toggle button. */
  setAppearance?(appearance: ThemeAppearance): void;
}

function colorForId(id: string | null): string {
  let h = 2166136261;
  const s = String(id || "guest");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return PALETTE[Math.abs(h) % PALETTE.length]!;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function avatar(viewer: PresenceViewer): HTMLSpanElement {
  const av = el("span", "avatar", viewer.initials || "?");
  av.style.background = colorForId(viewer.id);
  return av;
}

export function mountChrome(opts: {
  databaseName: string;
  databaseId: string;
  realtimeUrl: string;
  starred?: boolean;
  onToggleStar?: (nextStarred: boolean) => Promise<boolean> | boolean;
  appearancePreference?: ThemeAppearance;
  onToggleAppearance?: () => void;
  viewAsMember?: boolean;
  onToggleViewAsMember?: () => void;
}): ChromeHandle {
  document.documentElement.style.setProperty("--flamingo-chrome-height", `${CHROME_HEIGHT_PX}px`);

  const host = document.createElement("flamingo-chrome");
  host.style.cssText = `position:fixed;top:0;left:0;right:0;height:${CHROME_HEIGHT_PX}px;z-index:2147483000;display:block;`;
  const shadow = host.attachShadow({ mode: "open" });
  const style = el("style");
  style.textContent = STYLE;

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
    let isStarred = Boolean(opts.starred);
    let pending = false;
    const starBtn = el("button", isStarred ? "star-btn starred" : "star-btn", isStarred ? "★" : "☆");
    starBtn.type = "button";
    const syncStar = () => {
      starBtn.textContent = isStarred ? "★" : "☆";
      starBtn.className = isStarred ? "star-btn starred" : "star-btn";
      starBtn.title = isStarred ? `Unstar ${opts.databaseName}` : `Star ${opts.databaseName}`;
      starBtn.setAttribute("aria-label", starBtn.title);
      starBtn.setAttribute("aria-pressed", isStarred ? "true" : "false");
    };
    syncStar();
    starBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (pending) return;
      const next = !isStarred;
      isStarred = next;
      pending = true;
      syncStar();
      Promise.resolve(opts.onToggleStar!(next))
        .then((ok) => {
          if (!ok) {
            isStarred = !next;
            syncStar();
          }
        })
        .catch(() => {
          isStarred = !next;
          syncStar();
        })
        .finally(() => {
          pending = false;
        });
    });
    left.append(starBtn);
  }

  const right = el("div", "right");
  const actionsSlot = document.createElement("slot");
  actionsSlot.name = "actions";
  let themeBtn: HTMLButtonElement | null = null;
  const renderThemeBtn = (mode: ThemeAppearance) => {
    if (!themeBtn) return;
    const icon = mode === "light" ? "☀" : mode === "dark" ? "☾" : "◐";
    const text = mode === "light" ? "Light" : mode === "dark" ? "Dark" : "Auto";
    themeBtn.replaceChildren(icon, el("span", "theme-text", text));
    themeBtn.title = `Theme: ${text} (click to switch)`;
    themeBtn.setAttribute("aria-label", `Switch theme (current: ${text})`);
  };
  if (opts.onToggleAppearance) {
    themeBtn = el("button", "theme-btn");
    themeBtn.type = "button";
    renderThemeBtn(opts.appearancePreference ?? "system");
    themeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      opts.onToggleAppearance!();
    });
  }
  let memberBtn: HTMLButtonElement | null = null;
  if (opts.onToggleViewAsMember) {
    memberBtn = el("button", opts.viewAsMember ? "member-btn active" : "member-btn");
    memberBtn.type = "button";
    const prefix = opts.viewAsMember ? "Viewing as " : "View as ";
    memberBtn.setAttribute("aria-label", prefix + "member");
    memberBtn.append(el("span", "member-prefix", prefix), "member");
    memberBtn.title = opts.viewAsMember
      ? "Security Rules are enforced for you on this page (click to return to owner bypass)"
      : "Enforce Security Rules for you on this page instead of bypassing as owner";
    memberBtn.setAttribute("aria-pressed", opts.viewAsMember ? "true" : "false");
    memberBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      opts.onToggleViewAsMember!();
    });
  }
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
  right.append(
    actionsSlot,
    ...(memberBtn ? [memberBtn] : []),
    ...(themeBtn ? [themeBtn] : []),
    presenceBtn,
    popover,
  );
  bar.append(left, right);
  shadow.append(style, bar);
  document.body.prepend(host);

  let popOpen = false;
  const setPopOpen = (next: boolean) => {
    popOpen = next;
    popover.classList.toggle("open", popOpen);
    presenceBtn.setAttribute("aria-expanded", popOpen ? "true" : "false");
  };
  presenceBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    setPopOpen(!popOpen);
  });
  document.addEventListener("click", () => {
    if (popOpen) setPopOpen(false);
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

  let ws: WebSocket | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = 1000;
  let closedByPage = false;

  const sendPresence = () => {
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ op: "presence", page: window.location.pathname }));
    }
  };
  const scheduleReconnect = () => {
    if (closedByPage || retryTimer) return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, 15_000);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
  };
  const connect = () => {
    if (closedByPage) return;
    status = "connecting";
    render();
    const socket = new WebSocket(opts.realtimeUrl);
    ws = socket;
    socket.addEventListener("open", () => {
      if (closedByPage) {
        try {
          socket.close(1000, "pagehide");
        } catch {
          // ignore
        }
        return;
      }
      backoffMs = 1000;
      sendPresence();
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (closedByPage) {
          if (pingTimer) {
            clearInterval(pingTimer);
            pingTimer = null;
          }
          return;
        }
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ op: "ping" }));
      }, 25_000);
    });
    socket.addEventListener("message", (ev) => {
      if (closedByPage) return;
      let msg: { op?: string; viewers?: PresenceViewer[]; selfId?: string };
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.op === "presence" && Array.isArray(msg.viewers)) {
        status = "live";
        viewers = msg.viewers;
        selfId = msg.selfId ?? null;
        window.dispatchEvent(new CustomEvent("flamingo:presence", { detail: { viewers, selfId } }));
        render();
      }
    });
    socket.addEventListener("close", () => {
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
      if (ws === socket) ws = null;
      if (closedByPage) return;
      status = "offline";
      render();
      scheduleReconnect();
    });
  };
  window.addEventListener("pagehide", () => {
    closedByPage = true;
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
      try {
        ws.close(1000, "pagehide");
      } catch {
        // ignore
      }
    }
    ws = null;
  });
  connect();

  return { pageChanged: sendPresence, setAppearance: renderThemeBtn };
}
