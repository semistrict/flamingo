/**
 * Shell-side Comments UI for hosted `flamingo:pages` sites (runs in the trusted Flamingo shell).
 *
 * - Docks a clean `Comments` toggle into `<flamingo-chrome slot="actions">`
 *   (or floats top-right when `hideChrome: true`).
 * - Scoots the page iframe over on desktop (`--flamingo-comments-drawer-width`) instead of hovering over it.
 * - Inherits all org custom theme CSS variables (`--background`, `--foreground`, `--card`, `--popover`,
 *   `--primary`, `--border`, `--input`, `--ring`, `--radius`, `--font-sans`, light/dark/system).
 * - Notion + Linear inspired UX: zero-clutter default state, floating hover action toolbar,
 *   one-level threaded replies, any-emoji reactions, `@` mention autocomplete, and live LiveQuery sync.
 */

import type { HttpTransport } from "@flamingo/client";
import {
  RESERVED_COMMENTS_COLLECTION,
  SITE_COMMENTS_DETACHED_MESSAGE,
  SITE_COMMENTS_HOVER_MESSAGE,
  SITE_COMMENTS_NEW_MESSAGE,
  SITE_COMMENTS_READY_MESSAGE,
  SITE_COMMENTS_SCROLL_MESSAGE,
  SITE_COMMENTS_SELECT_MESSAGE,
  SITE_COMMENTS_SYNC_MESSAGE,
  slugifyMentionHandle,
  type DatabaseAgentInfo,
  type LiveQueryServerFrame,
  type PresenceViewer,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { SITE_REQUEST_HEADER, type ShellConfig } from "../sites/shell-config.ts";

export interface CommentsShellHandle {
  handleFrameMessage(message: Record<string, unknown>): boolean;
  routeChanged(route: string): void;
}

const DRAWER_WIDTH_PX = 360;
const QUICK_EMOJIS = ["👍", "❤️", "🎉", "👀", "🔥", "😄", "🚀", "🤔"];
const AVATAR_PALETTE = [
  "var(--primary, #f472b6)",
  "var(--chart-2, #38bdf8)",
  "var(--chart-5, #34d399)",
  "var(--chart-3, #fbbf24)",
  "var(--chart-4, #a78bfa)",
  "var(--chart-6, #818cf8)",
];

const SVG_NS = "http://www.w3.org/2000/svg";

function svgIcon(paths: string[], size = 14): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.55");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  return svg;
}

const ICONS = {
  comment: [
    "M2.5 3.5A1.5 1.5 0 0 1 4 2h8a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 12 11H6.5L3.25 13.75A.5.5 0 0 1 2.5 13.36V3.5Z",
  ],
  pin: [
    "M8 14.25s4.25-3.6 4.25-7.25a4.25 4.25 0 1 0-8.5 0c0 3.65 4.25 7.25 4.25 7.25Z",
    "M8 8.75a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5Z",
  ],
  plus: ["M8 3.25v9.5", "M3.25 8h9.5"],
  close: ["M4 4l8 8", "M12 4l-8 8"],
  checkCircle: [
    "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z",
    "M5.5 8.15 7.2 9.85 10.6 6.4",
  ],
  reopen: [
    "M3.5 7.5A4.75 4.75 0 1 1 4.9 11.1",
    "M3.5 4.25V7.5H6.75",
  ],
  smilePlus: [
    "M8 13.75A5.75 5.75 0 1 1 13.75 8",
    "M5.75 9.5c.6.8 1.35 1.2 2.25 1.2.9 0 1.65-.4 2.25-1.2",
    "M6 6.5h.01",
    "M10 6.5h.01",
    "M12.5 10.5v3.5",
    "M10.75 12.25h3.5",
  ],
  edit: [
    "M11.35 2.65a1.5 1.5 0 0 1 2.12 2.12L6.2 12.04l-3.05.93.93-3.05 7.27-7.27Z",
  ],
  trash: [
    "M3.25 4.5h9.5",
    "M6.25 4.5V3.25A.75.75 0 0 1 7 2.5h2a.75.75 0 0 1 .75.75V4.5",
    "M4.5 4.5l.6 8.2a1 1 0 0 0 1 .93h3.8a1 1 0 0 0 1-.93l.6-8.2",
  ],
  send: ["M8 12.25V3.75", "M4.5 7.25 8 3.75l3.5 3.5"],
  page: [
    "M4 2.5h5.25L12.5 5.75V13.5H4V2.5Z",
    "M9.25 2.5v3.25H12.5",
  ],
};

function colorForId(id: string): string {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return AVATAR_PALETTE[Math.abs(h) % AVATAR_PALETTE.length]!;
}

function initialsFor(name: string): string {
  const clean = name.trim();
  if (!clean) return "?";
  const parts = clean.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

function relativeTime(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 45) return "now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 86400 * 14) return `${Math.floor(diff / 86400)}d`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

interface CommentAuthorData {
  id?: string;
  name?: string;
  handle?: string;
  type?: string;
  isOwner?: boolean;
  agentName?: string;
  agentHandle?: string;
}

interface AnchorData {
  type?: "text" | "point" | "page";
  exact?: string;
  prefix?: string;
  suffix?: string;
  selector?: string;
  xRatio?: number;
  yRatio?: number;
  tagName?: string;
  label?: string;
}

export function mountCommentsShell(opts: {
  config: ShellConfig;
  frame: HTMLIFrameElement;
  http: HttpTransport;
}): CommentsShellHandle {
  const { config, frame, http } = opts;
  const commentsApiUrl = `${config.apiBase}/comments`;

  const threadsById = new Map<string, RecordEnvelope>();
  const repliesByThread = new Map<string, Map<string, RecordEnvelope>>();
  const detachedThreads = new Set<string>();
  const dbAgents: DatabaseAgentInfo[] = Array.isArray(config.agents) ? config.agents : [];
  let presenceViewers: PresenceViewer[] = [];

  let activeRoute = currentRouteFromLocation();
  let drawerOpen = false;
  let activeTab: "open" | "resolved" = "open";
  let scopeFilter: "page" | "all" = "page";
  let activeThreadId: string | null = null;
  let hoveredThreadId: string | null = null;
  let pendingScrollTarget: { threadId: string; anchor: AnchorData } | null = null;
  let pendingComposer: { anchor: AnchorData; x: number; y: number } | null = null;
  let activeEmojiTarget: { path: string; currentReactions: Record<string, string[]> } | null = null;
  let editingTarget: { path: string; body: string } | null = null;

  function currentRouteFromLocation(): string {
    const pathname = location.pathname || "/";
    if (pathname.startsWith(config.siteBase)) {
      const rest = pathname.slice(config.siteBase.length);
      return rest.startsWith("/") ? rest : `/${rest}`;
    }
    return "/";
  }

  function postToFrame(msg: Record<string, unknown>): void {
    frame.contentWindow?.postMessage(msg, "*");
  }

  function ingestRecord(rec: RecordEnvelope): void {
    if (!rec || typeof rec.path !== "string") return;
    if (rec.collection === RESERVED_COMMENTS_COLLECTION) {
      threadsById.set(rec.id, rec);
      return;
    }
    const m = /^flamingo:comments\/([^/]+)\/replies$/.exec(rec.collection);
    if (m) {
      const threadId = m[1]!;
      let map = repliesByThread.get(threadId);
      if (!map) {
        map = new Map();
        repliesByThread.set(threadId, map);
      }
      map.set(rec.id, rec);
    }
  }

  function removeRecord(rec: RecordEnvelope): void {
    if (!rec || typeof rec.path !== "string") return;
    if (rec.collection === RESERVED_COMMENTS_COLLECTION) {
      threadsById.delete(rec.id);
      repliesByThread.delete(rec.id);
      if (activeThreadId === rec.id) activeThreadId = null;
      return;
    }
    const m = /^flamingo:comments\/([^/]+)\/replies$/.exec(rec.collection);
    if (m) {
      repliesByThread.get(m[1]!)?.delete(rec.id);
    }
  }

  async function apiRequest<T>(method: "POST" | "PATCH" | "DELETE", body: unknown): Promise<T> {
    const res = await fetch(commentsApiUrl, {
      method,
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        [SITE_REQUEST_HEADER]: "1",
      },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    if (!res.ok) {
      throw new Error(json?.error?.message || `Comment request failed (${res.status})`);
    }
    return json as T;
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

  function getMentionCandidates(): Array<{ handle: string; name: string; isAgent: boolean }> {
    const byHandle = new Map<string, { handle: string; name: string; isAgent: boolean }>();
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

  /* ----------------------------- Top-Bar / Floating Comments Toggle ----------------------------- */

  const controlsHost = document.createElement("flamingo-comments-controls");
  controlsHost.setAttribute("slot", "actions");
  const controlsShadow = controlsHost.attachShadow({ mode: "open" });
  const controlsStyle = document.createElement("style");
  controlsStyle.textContent = `
    :host {
      all: initial; display: inline-flex; align-items: center; gap: 6px;
      font-family: var(--font-sans, "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
      font-size: 12px; color: #f4f4f8;
    }
    :host([data-floating="1"]) {
      position: fixed; top: 12px; right: 12px; z-index: 2147483001;
      transition: right 180ms cubic-bezier(0.2, 0, 0, 1);
    }
    :host([data-floating="1"][data-drawer-open="1"]) {
      right: ${DRAWER_WIDTH_PX + 12}px;
    }
    @media (max-width: 819px) {
      :host([data-floating="1"][data-drawer-open="1"]) { right: 12px; }
    }
    .btn {
      all: unset; display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px;
      border-radius: 999px; background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(255, 255, 255, 0.12); color: #e4e6f2; font-family: inherit;
      font-size: 12px; font-weight: 500; cursor: pointer; user-select: none;
      transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
    }
    .btn:hover { background: rgba(255, 255, 255, 0.12); border-color: rgba(255, 255, 255, 0.24); }
    .btn.active {
      background: color-mix(in oklch, var(--primary, #f472b6) 24%, transparent);
      border-color: color-mix(in oklch, var(--primary, #f472b6) 65%, transparent);
      color: #ffffff;
    }
    :host([data-floating="1"]) .btn {
      padding: 6px 11px; border-radius: min(var(--radius, 0.625rem), 999px);
      background: color-mix(in oklch, var(--popover, oklch(0.195 0.02 264)) 94%, transparent);
      backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
      border: 1px solid var(--border, oklch(0.29 0.024 264));
      color: var(--popover-foreground, oklch(0.955 0.008 264));
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
    }
    :host([data-floating="1"]) .btn:hover {
      background: var(--accent, oklch(0.26 0.026 264));
      color: var(--accent-foreground, var(--popover-foreground, #ffffff));
    }
    :host([data-floating="1"]) .btn.active {
      background: color-mix(in oklch, var(--primary, #f472b6) 15%, var(--popover, #181a24));
      border-color: color-mix(in oklch, var(--primary, #f472b6) 55%, var(--border, #444));
      color: var(--popover-foreground, #ffffff);
    }
    .badge {
      display: inline-flex; align-items: center; justify-content: center; min-width: 17px; height: 17px;
      padding: 0 5px; border-radius: 999px;
      background: var(--primary, oklch(0.69 0.21 355));
      color: var(--primary-foreground, #ffffff);
      font-size: 10.5px; font-weight: 600; font-variant-numeric: tabular-nums;
    }
    .badge.zero {
      background: rgba(255, 255, 255, 0.12); color: rgba(255, 255, 255, 0.62);
    }
    :host([data-floating="1"]) .badge.zero {
      background: var(--muted, oklch(0.22 0.018 264));
      color: var(--muted-foreground, oklch(0.68 0.024 264));
    }
  `;

  const toggleDrawerBtn = document.createElement("button");
  toggleDrawerBtn.type = "button";
  toggleDrawerBtn.className = "btn";
  toggleDrawerBtn.title = "Toggle comments panel";
  const countBadge = document.createElement("span");
  countBadge.className = "badge zero";
  countBadge.textContent = "0";
  const lbl = document.createElement("span");
  lbl.textContent = "Comments";
  toggleDrawerBtn.append(svgIcon(ICONS.comment, 13), lbl, countBadge);
  controlsShadow.append(controlsStyle, toggleDrawerBtn);

  const dockControls = () => {
    const chromeHost = document.querySelector("flamingo-chrome");
    if (chromeHost) {
      controlsHost.removeAttribute("data-floating");
      if (controlsHost.parentElement !== chromeHost) chromeHost.appendChild(controlsHost);
    } else {
      controlsHost.setAttribute("data-floating", "1");
      if (!controlsHost.isConnected) document.body.appendChild(controlsHost);
    }
  };
  dockControls();

  /* ----------------------------- Main Shell Overlay (Drawer, Composer, Pickers) ----------------------------- */

  const host = document.createElement("flamingo-comments");
  host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147482995;display:block;";
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = `
    :host {
      all: initial;
      font-family: var(--font-sans, "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
      font-size: 13px;
      line-height: 1.45;
      color: var(--foreground, oklch(0.955 0.008 264));
      -webkit-font-smoothing: antialiased;
    }
    * { box-sizing: border-box; }
    .layer { position: fixed; inset: 0; pointer-events: none; }

    /* ---- Floating Composer (Notion / Linear style) ---- */
    .composer {
      position: fixed; pointer-events: auto; width: 320px; max-width: calc(100vw - 24px);
      background: var(--popover, oklch(0.195 0.02 264));
      color: var(--popover-foreground, oklch(0.955 0.008 264));
      border: 1px solid var(--border, oklch(0.29 0.024 264));
      border-radius: calc(var(--radius, 0.625rem) + 2px);
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.28), 0 2px 6px rgba(0, 0, 0, 0.12);
      padding: 10px 12px; display: none; flex-direction: column; gap: 8px;
    }
    .composer.open { display: flex; }
    .composer-quote {
      display: flex; align-items: center; gap: 6px;
      font-size: 11.5px; color: var(--muted-foreground, oklch(0.68 0.024 264));
      border-left: 2px solid var(--warning, oklch(0.77 0.16 70));
      padding: 2px 8px;
      background: color-mix(in oklch, var(--warning, #fbbf24) 9%, transparent);
      border-radius: 0 calc(var(--radius, 0.625rem) * 0.5) calc(var(--radius, 0.625rem) * 0.5) 0;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .composer-quote.pin {
      border-left-color: var(--primary, oklch(0.69 0.21 355));
      background: color-mix(in oklch, var(--primary, #f472b6) 10%, transparent);
    }
    .composer-quote.page {
      border-left-color: var(--info, oklch(0.68 0.16 250));
      background: color-mix(in oklch, var(--info, #38bdf8) 10%, transparent);
    }

    /* ---- Docked Side Panel (pushes page over on desktop) ---- */
    .drawer {
      position: fixed; top: var(--flamingo-chrome-height, 0px); right: 0; bottom: 0;
      width: ${DRAWER_WIDTH_PX}px; max-width: 94vw;
      background: var(--background, oklch(0.145 0.014 264));
      color: var(--foreground, oklch(0.955 0.008 264));
      border-left: 1px solid var(--border, oklch(0.29 0.024 264));
      pointer-events: auto; display: flex; flex-direction: column;
      transform: translateX(100%);
      transition: transform 180ms cubic-bezier(0.2, 0, 0, 1);
    }
    @media (max-width: 819px) {
      .drawer { box-shadow: -12px 0 36px rgba(0, 0, 0, 0.3); }
    }
    .drawer.open { transform: translateX(0); }

    .drawer-header {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 11px 14px;
      border-bottom: 1px solid var(--border, oklch(0.29 0.024 264));
    }
    .drawer-title {
      font-size: 13px; font-weight: 600; letter-spacing: -0.01em;
      color: var(--foreground, oklch(0.955 0.008 264));
    }
    .drawer-actions { display: flex; align-items: center; gap: 4px; }
    .ghost-btn {
      all: unset; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
      height: 26px; min-width: 26px; padding: 0 7px;
      border-radius: min(var(--radius, 0.625rem), 7px);
      color: var(--muted-foreground, oklch(0.68 0.024 264));
      font-family: inherit; font-size: 12px; font-weight: 500; cursor: pointer;
      transition: background 110ms ease, color 110ms ease;
    }
    .ghost-btn:hover {
      background: var(--accent, oklch(0.26 0.026 264));
      color: var(--accent-foreground, var(--foreground, #ffffff));
    }
    .ghost-btn.icon-only { padding: 0; width: 26px; }
    .btn-secondary {
      all: unset; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
      padding: 4px 10px; border-radius: min(var(--radius, 0.625rem), 7px);
      background: var(--secondary, oklch(0.24 0.022 264));
      border: 1px solid var(--border, oklch(0.29 0.024 264));
      color: var(--secondary-foreground, var(--foreground, #e4e6f2));
      font-family: inherit; font-size: 12px; font-weight: 500; cursor: pointer;
      transition: background 110ms ease, border-color 110ms ease;
    }
    .btn-secondary:hover { background: var(--accent, oklch(0.26 0.026 264)); }
    .btn-primary {
      all: unset; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
      padding: 4px 11px; border-radius: min(var(--radius, 0.625rem), 7px);
      background: var(--primary, oklch(0.69 0.21 355));
      color: var(--primary-foreground, #ffffff);
      font-family: inherit; font-size: 12px; font-weight: 600; cursor: pointer;
      transition: opacity 110ms ease;
    }
    .btn-primary:hover { opacity: 0.9; }
    .btn-primary:disabled { opacity: 0.45; cursor: default; }

    .drawer-bar {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 7px 14px;
      border-bottom: 1px solid color-mix(in oklch, var(--border, oklch(0.29 0.024 264)) 70%, transparent);
    }
    .tabs {
      display: inline-flex; align-items: center; gap: 2px; padding: 2px;
      border-radius: min(var(--radius, 0.625rem), 8px);
      background: var(--muted, oklch(0.22 0.018 264));
    }
    .tab {
      all: unset; padding: 3px 9px; border-radius: calc(min(var(--radius, 0.625rem), 8px) - 2px);
      font-family: inherit; font-size: 11.5px; font-weight: 500;
      color: var(--muted-foreground, oklch(0.68 0.024 264)); cursor: pointer;
      transition: background 110ms ease, color 110ms ease;
    }
    .tab:hover { color: var(--foreground, #ffffff); }
    .tab.active {
      background: var(--card, oklch(0.185 0.018 264));
      color: var(--card-foreground, var(--foreground, #ffffff));
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.14);
    }
    .scope-btn {
      all: unset; font-family: inherit; font-size: 11.5px; font-weight: 500;
      color: var(--muted-foreground, oklch(0.68 0.024 264)); cursor: pointer;
      padding: 3px 7px; border-radius: min(var(--radius, 0.625rem), 6px);
      transition: background 110ms ease, color 110ms ease;
    }
    .scope-btn:hover {
      background: var(--accent, oklch(0.26 0.026 264));
      color: var(--accent-foreground, var(--foreground, #ffffff));
    }

    .drawer-list {
      flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px;
    }
    .empty {
      padding: 36px 20px; text-align: center;
      color: var(--muted-foreground, oklch(0.68 0.024 264));
      font-size: 12.5px; line-height: 1.55;
      display: flex; flex-direction: column; align-items: center; gap: 8px;
    }
    .empty-icon {
      width: 34px; height: 34px; border-radius: 999px;
      background: var(--muted, oklch(0.22 0.018 264));
      color: var(--muted-foreground, oklch(0.68 0.024 264));
      display: inline-flex; align-items: center; justify-content: center;
    }

    /* ---- Thread Card (Linear + Notion unified container) ---- */
    .card {
      background: var(--card, oklch(0.185 0.018 264));
      color: var(--card-foreground, var(--foreground, oklch(0.955 0.008 264)));
      border: 1px solid var(--border, oklch(0.29 0.024 264));
      border-radius: var(--radius, 0.625rem);
      padding: 12px; display: flex; flex-direction: column; gap: 10px;
      cursor: pointer;
      transition: border-color 140ms ease, box-shadow 140ms ease, background 140ms ease;
    }
    .card:hover {
      border-color: color-mix(in oklch, var(--primary, #f472b6) 35%, var(--border, #444));
    }
    .card.active {
      border-color: color-mix(in oklch, var(--primary, #f472b6) 60%, var(--border, #444));
      box-shadow: 0 0 0 1px color-mix(in oklch, var(--primary, #f472b6) 20%, transparent);
    }
    .card-anchor {
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
      font-size: 11.5px; color: var(--muted-foreground, oklch(0.68 0.024 264));
      border-left: 2px solid var(--warning, oklch(0.77 0.16 70));
      padding: 2px 8px; border-radius: 0 4px 4px 0; cursor: pointer;
      background: color-mix(in oklch, var(--warning, #fbbf24) 8%, transparent);
      transition: background 110ms ease, color 110ms ease;
    }
    .card-anchor:hover { color: var(--card-foreground, var(--foreground, #ffffff)); }
    .card-anchor.point {
      border-left-color: var(--primary, oklch(0.69 0.21 355));
      background: color-mix(in oklch, var(--primary, #f472b6) 9%, transparent);
    }
    .card-anchor.page {
      border-left-color: var(--info, oklch(0.68 0.16 250));
      background: color-mix(in oklch, var(--info, #38bdf8) 8%, transparent);
    }
    .anchor-left { display: inline-flex; align-items: center; gap: 5px; min-width: 0; flex: 1; }
    .anchor-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .detached-tag {
      font-size: 10px; font-weight: 500;
      color: var(--warning, oklch(0.77 0.16 70));
      background: color-mix(in oklch, var(--warning, #fbbf24) 15%, transparent);
      padding: 1px 6px; border-radius: 999px; flex-shrink: 0;
    }

    /* ---- Individual Message + Floating Hover Action Toolbar ---- */
    .msg { position: relative; display: flex; flex-direction: column; gap: 5px; }
    .msg-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-height: 22px; }
    .msg-author { display: flex; align-items: center; gap: 7px; min-width: 0; }
    .avatar {
      width: 21px; height: 21px; border-radius: 999px; display: inline-flex; align-items: center;
      justify-content: center; font-size: 9.5px; font-weight: 700;
      color: var(--primary-foreground, #ffffff); flex-shrink: 0; letter-spacing: -0.02em;
    }
    .author-name {
      font-size: 12.5px; font-weight: 600;
      color: var(--card-foreground, var(--foreground, #f4f5fa));
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .agent-pill {
      font-size: 9.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em;
      padding: 1px 5px; border-radius: 999px;
      background: color-mix(in oklch, var(--primary, #f472b6) 16%, transparent);
      color: var(--primary, oklch(0.69 0.21 355));
      border: 1px solid color-mix(in oklch, var(--primary, #f472b6) 32%, transparent);
      flex-shrink: 0;
    }
    .time {
      font-size: 11px; color: var(--muted-foreground, oklch(0.68 0.024 264)); flex-shrink: 0;
    }
    .msg-tools {
      position: absolute; top: -4px; right: -2px;
      display: inline-flex; align-items: center; gap: 1px; padding: 2px;
      border-radius: min(var(--radius, 0.625rem), 7px);
      background: var(--popover, oklch(0.195 0.02 264));
      border: 1px solid var(--border, oklch(0.29 0.024 264));
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.16);
      opacity: 0; pointer-events: none; transition: opacity 100ms ease;
    }
    .msg:hover .msg-tools, .msg:focus-within .msg-tools { opacity: 1; pointer-events: auto; }
    .tool-btn {
      all: unset; width: 22px; height: 22px; border-radius: calc(min(var(--radius, 0.625rem), 7px) - 2px);
      display: inline-flex; align-items: center; justify-content: center;
      color: var(--muted-foreground, oklch(0.68 0.024 264)); cursor: pointer;
      transition: background 100ms ease, color 100ms ease;
    }
    .tool-btn:hover {
      background: var(--accent, oklch(0.26 0.026 264));
      color: var(--accent-foreground, var(--popover-foreground, #ffffff));
    }
    .tool-btn.resolve:hover {
      color: var(--success, oklch(0.72 0.17 155));
      background: color-mix(in oklch, var(--success, #34d399) 14%, transparent);
    }
    .tool-btn.danger:hover {
      color: var(--destructive, oklch(0.64 0.21 18));
      background: color-mix(in oklch, var(--destructive, #fb7185) 14%, transparent);
    }

    .msg-body {
      font-size: 13px; line-height: 1.5;
      color: var(--card-foreground, var(--foreground, #e4e6f2));
      white-space: pre-wrap; word-break: break-word;
      padding-left: 28px;
    }
    .mention {
      padding: 0 4px; border-radius: 4px; font-weight: 500;
      background: color-mix(in oklch, var(--info, #38bdf8) 15%, transparent);
      color: var(--info, oklch(0.68 0.16 250));
    }
    .mention.agent {
      background: color-mix(in oklch, var(--primary, #f472b6) 16%, transparent);
      color: var(--primary, oklch(0.69 0.21 355));
    }

    .reactions {
      display: flex; flex-wrap: wrap; align-items: center; gap: 4px;
      padding-left: 28px; margin-top: 2px;
    }
    .react-pill {
      all: unset; display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px;
      border-radius: 999px; font-family: inherit; font-size: 11.5px; font-variant-numeric: tabular-nums;
      background: var(--secondary, oklch(0.24 0.022 264));
      border: 1px solid var(--border, oklch(0.29 0.024 264));
      color: var(--secondary-foreground, var(--foreground, #d8dbea));
      cursor: pointer; transition: background 110ms ease, border-color 110ms ease;
    }
    .react-pill:hover { background: var(--accent, oklch(0.26 0.026 264)); }
    .react-pill.mine {
      background: color-mix(in oklch, var(--primary, #f472b6) 15%, transparent);
      border-color: color-mix(in oklch, var(--primary, #f472b6) 45%, transparent);
      color: var(--foreground, #ffffff);
    }
    .react-add {
      all: unset; display: inline-flex; align-items: center; justify-content: center;
      width: 22px; height: 22px; border-radius: 999px;
      color: var(--muted-foreground, oklch(0.68 0.024 264));
      border: 1px solid transparent; cursor: pointer;
      transition: background 110ms ease, color 110ms ease, border-color 110ms ease;
    }
    .react-add:hover {
      background: var(--accent, oklch(0.26 0.026 264));
      border-color: var(--border, oklch(0.29 0.024 264));
      color: var(--accent-foreground, var(--foreground, #ffffff));
    }

    /* ---- Single-level replies inside the thread card ---- */
    .replies {
      display: flex; flex-direction: column; gap: 10px;
      margin-left: 10px; padding-left: 14px; padding-top: 2px;
      border-left: 1.5px solid var(--border, oklch(0.29 0.024 264));
    }

    /* ---- Inline Reply Input (Notion / Linear style) ---- */
    .reply-wrap {
      display: flex; align-items: flex-end; gap: 7px;
      padding-top: 8px;
      border-top: 1px solid color-mix(in oklch, var(--border, oklch(0.29 0.024 264)) 65%, transparent);
    }
    .reply-box {
      flex: 1; display: flex; align-items: flex-end; gap: 6px;
      background: var(--background, oklch(0.145 0.014 264));
      border: 1px solid var(--input, oklch(0.27 0.022 264));
      border-radius: min(var(--radius, 0.625rem), 10px);
      padding: 5px 6px 5px 9px;
      transition: border-color 120ms ease, box-shadow 120ms ease;
    }
    .reply-box:focus-within {
      border-color: var(--ring, var(--primary, #f472b6));
      box-shadow: 0 0 0 2px color-mix(in oklch, var(--ring, var(--primary, #f472b6)) 18%, transparent);
    }
    .ta {
      width: 100%; min-height: 54px; max-height: 160px; resize: vertical;
      border-radius: min(var(--radius, 0.625rem), 8px);
      border: 1px solid var(--input, oklch(0.27 0.022 264));
      background: var(--background, oklch(0.145 0.014 264));
      color: var(--foreground, oklch(0.955 0.008 264));
      font-family: inherit; font-size: 12.5px; line-height: 1.45; padding: 7px 9px; outline: none;
      transition: border-color 120ms ease, box-shadow 120ms ease;
    }
    .ta:focus {
      border-color: var(--ring, var(--primary, #f472b6));
      box-shadow: 0 0 0 2px color-mix(in oklch, var(--ring, var(--primary, #f472b6)) 18%, transparent);
    }
    .ta::placeholder, .reply-ta::placeholder, .emoji-input::placeholder {
      color: var(--muted-foreground, oklch(0.68 0.024 264));
    }
    .reply-ta {
      flex: 1; border: 0; background: transparent; color: var(--foreground, oklch(0.955 0.008 264));
      font-family: inherit; font-size: 12.5px; line-height: 1.4;
      min-height: 22px; max-height: 110px; resize: none; outline: none; padding: 2px 0;
    }
    .send-circle {
      all: unset; width: 24px; height: 24px; border-radius: 999px; flex-shrink: 0;
      display: inline-flex; align-items: center; justify-content: center;
      background: var(--primary, oklch(0.69 0.21 355));
      color: var(--primary-foreground, #ffffff);
      cursor: pointer; transition: opacity 110ms ease, transform 110ms ease;
    }
    .send-circle:hover { opacity: 0.9; }
    .send-circle:disabled {
      background: var(--muted, oklch(0.22 0.018 264));
      color: var(--muted-foreground, oklch(0.68 0.024 264));
      cursor: default; opacity: 0.65;
    }

    .row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
    .hint { font-size: 11px; color: var(--muted-foreground, oklch(0.68 0.024 264)); }

    /* ---- Mention Autocomplete & Emoji Picker ---- */
    .mention-menu {
      position: fixed; pointer-events: auto; min-width: 214px; max-width: 290px;
      background: var(--popover, oklch(0.195 0.02 264));
      color: var(--popover-foreground, oklch(0.955 0.008 264));
      border: 1px solid var(--border, oklch(0.29 0.024 264));
      border-radius: min(var(--radius, 0.625rem), 10px);
      box-shadow: 0 12px 28px rgba(0, 0, 0, 0.26);
      padding: 4px; display: none; flex-direction: column; gap: 2px; z-index: 20;
    }
    .mention-menu.open { display: flex; }
    .mention-opt {
      all: unset; display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 6px 8px; border-radius: calc(min(var(--radius, 0.625rem), 10px) - 3px);
      cursor: pointer; font-family: inherit; font-size: 12px;
      color: var(--popover-foreground, oklch(0.955 0.008 264));
    }
    .mention-opt:hover, .mention-opt.selected {
      background: var(--accent, oklch(0.26 0.026 264));
      color: var(--accent-foreground, var(--popover-foreground, #ffffff));
    }
    .mention-meta {
      display: inline-flex; align-items: center; gap: 5px; font-size: 11px;
      color: var(--muted-foreground, oklch(0.68 0.024 264));
    }

    .emoji-pop {
      position: fixed; pointer-events: auto;
      background: var(--popover, oklch(0.195 0.02 264));
      color: var(--popover-foreground, oklch(0.955 0.008 264));
      border: 1px solid var(--border, oklch(0.29 0.024 264));
      border-radius: min(var(--radius, 0.625rem), 10px);
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.26);
      padding: 8px; display: none; flex-direction: column; gap: 6px; width: 238px; z-index: 25;
    }
    .emoji-pop.open { display: flex; }
    .emoji-grid { display: flex; flex-wrap: wrap; gap: 3px; }
    .emoji-btn {
      all: unset; width: 26px; height: 26px; border-radius: 6px; display: inline-flex;
      align-items: center; justify-content: center; font-size: 15px; cursor: pointer;
    }
    .emoji-btn:hover { background: var(--accent, oklch(0.26 0.026 264)); }
    .emoji-input {
      width: 100%; padding: 5px 8px; border-radius: min(var(--radius, 0.625rem), 7px);
      border: 1px solid var(--input, oklch(0.27 0.022 264));
      background: var(--background, oklch(0.145 0.014 264));
      color: var(--foreground, oklch(0.955 0.008 264));
      font-family: inherit; font-size: 12px; outline: none;
    }
    .emoji-input:focus { border-color: var(--ring, var(--primary, #f472b6)); }

    .toast {
      position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%); pointer-events: auto;
      padding: 7px 14px; border-radius: 999px;
      background: var(--destructive, oklch(0.64 0.21 18));
      color: var(--destructive-foreground, #ffffff);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
      font-size: 12px; font-weight: 500; display: none;
    }
    .toast.open { display: block; }
  `;

  const layer = document.createElement("div");
  layer.className = "layer";

  const composer = document.createElement("div");
  composer.className = "composer";
  const composerQuote = document.createElement("div");
  composerQuote.className = "composer-quote";
  const composerTa = document.createElement("textarea");
  composerTa.className = "ta";
  composerTa.placeholder = "Add a comment… type @ to mention";
  const composerRow = document.createElement("div");
  composerRow.className = "row";
  const composerHint = document.createElement("span");
  composerHint.className = "hint";
  composerHint.textContent = "Enter to post · Shift+Enter for newline";
  const composerBtns = document.createElement("div");
  composerBtns.className = "drawer-actions";
  const composerCancel = document.createElement("button");
  composerCancel.type = "button";
  composerCancel.className = "btn-secondary";
  composerCancel.textContent = "Cancel";
  const composerPost = document.createElement("button");
  composerPost.type = "button";
  composerPost.className = "btn-primary";
  composerPost.textContent = "Post";
  composerBtns.append(composerCancel, composerPost);
  composerRow.append(composerHint, composerBtns);
  composer.append(composerQuote, composerTa, composerRow);

  const drawer = document.createElement("aside");
  drawer.className = "drawer";
  const drawerHeader = document.createElement("div");
  drawerHeader.className = "drawer-header";
  const drawerTitle = document.createElement("div");
  drawerTitle.className = "drawer-title";
  drawerTitle.textContent = "Comments";
  const drawerActions = document.createElement("div");
  drawerActions.className = "drawer-actions";
  const pageCommentBtn = document.createElement("button");
  pageCommentBtn.type = "button";
  pageCommentBtn.className = "ghost-btn";
  pageCommentBtn.append(svgIcon(ICONS.plus, 13), document.createTextNode("Page"));
  pageCommentBtn.title = "Add a general comment on this page";
  const closeDrawerBtn = document.createElement("button");
  closeDrawerBtn.type = "button";
  closeDrawerBtn.className = "ghost-btn icon-only";
  closeDrawerBtn.title = "Close comments";
  closeDrawerBtn.append(svgIcon(ICONS.close, 14));
  drawerActions.append(pageCommentBtn, closeDrawerBtn);
  drawerHeader.append(drawerTitle, drawerActions);

  const drawerBar = document.createElement("div");
  drawerBar.className = "drawer-bar";
  const tabsEl = document.createElement("div");
  tabsEl.className = "tabs";
  const openTabBtn = document.createElement("button");
  openTabBtn.type = "button";
  openTabBtn.className = "tab active";
  const resolvedTabBtn = document.createElement("button");
  resolvedTabBtn.type = "button";
  resolvedTabBtn.className = "tab";
  tabsEl.append(openTabBtn, resolvedTabBtn);
  const scopeBtn = document.createElement("button");
  scopeBtn.type = "button";
  scopeBtn.className = "scope-btn";
  drawerBar.append(tabsEl, scopeBtn);

  const drawerList = document.createElement("div");
  drawerList.className = "drawer-list";
  drawer.append(drawerHeader, drawerBar, drawerList);

  const mentionMenu = document.createElement("div");
  mentionMenu.className = "mention-menu";

  const emojiPop = document.createElement("div");
  emojiPop.className = "emoji-pop";
  const emojiGrid = document.createElement("div");
  emojiGrid.className = "emoji-grid";
  for (const em of QUICK_EMOJIS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "emoji-btn";
    b.textContent = em;
    b.addEventListener("click", () => {
      if (activeEmojiTarget) void toggleReaction(activeEmojiTarget.path, activeEmojiTarget.currentReactions, em);
      closeEmojiPop();
    });
    emojiGrid.append(b);
  }
  const emojiInput = document.createElement("input");
  emojiInput.type = "text";
  emojiInput.className = "emoji-input";
  emojiInput.placeholder = "Type or paste any emoji + Enter";
  emojiInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      const val = emojiInput.value.trim();
      if (val && activeEmojiTarget) void toggleReaction(activeEmojiTarget.path, activeEmojiTarget.currentReactions, val);
      emojiInput.value = "";
      closeEmojiPop();
    } else if (ev.key === "Escape") {
      closeEmojiPop();
    }
  });
  emojiPop.append(emojiGrid, emojiInput);

  const toastEl = document.createElement("div");
  toastEl.className = "toast";

  layer.append(composer, drawer, mentionMenu, emojiPop, toastEl);
  shadow.append(style, layer);
  document.body.appendChild(host);

  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  const showToast = (msg: string) => {
    toastEl.textContent = msg;
    toastEl.classList.add("open");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("open"), 3600);
  };

  /* ----------------------------- Mention Autocomplete ----------------------------- */

  let mentionState: {
    textarea: HTMLTextAreaElement;
    startIdx: number;
    endIdx: number;
    options: Array<{ handle: string; name: string; isAgent: boolean }>;
    selectedIdx: number;
  } | null = null;

  const closeMentionMenu = () => {
    mentionState = null;
    mentionMenu.classList.remove("open");
    mentionMenu.replaceChildren();
  };

  const applyMention = (handle: string) => {
    if (!mentionState) return;
    const { textarea, startIdx, endIdx } = mentionState;
    const val = textarea.value;
    const inserted = `@${handle} `;
    textarea.value = val.slice(0, startIdx) + inserted + val.slice(endIdx);
    const nextPos = startIdx + inserted.length;
    textarea.focus();
    textarea.setSelectionRange(nextPos, nextPos);
    textarea.dispatchEvent(new Event("input"));
    closeMentionMenu();
  };

  const renderMentionMenu = () => {
    if (!mentionState || mentionState.options.length === 0) {
      closeMentionMenu();
      return;
    }
    const rect = mentionState.textarea.getBoundingClientRect();
    mentionMenu.style.top = `${Math.min(window.innerHeight - 180, rect.bottom + 4)}px`;
    mentionMenu.style.left = `${Math.max(8, Math.min(window.innerWidth - 260, rect.left))}px`;
    mentionMenu.replaceChildren();
    mentionState.options.forEach((opt, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `mention-opt${idx === mentionState!.selectedIdx ? " selected" : ""}`;
      const l = document.createElement("span");
      l.textContent = `@${opt.handle}`;
      const r = document.createElement("span");
      r.className = "mention-meta";
      const nameSpan = document.createElement("span");
      nameSpan.textContent = opt.name;
      r.append(nameSpan);
      if (opt.isAgent) {
        const pill = document.createElement("span");
        pill.className = "agent-pill";
        pill.textContent = "Agent";
        r.append(pill);
      }
      btn.append(l, r);
      btn.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        applyMention(opt.handle);
      });
      mentionMenu.append(btn);
    });
    mentionMenu.classList.add("open");
  };

  const attachMentionAutocomplete = (textarea: HTMLTextAreaElement) => {
    textarea.addEventListener("input", () => {
      const pos = textarea.selectionStart || 0;
      const before = textarea.value.slice(0, pos);
      const match = /(?:^|[\s(])@([a-zA-Z0-9_-]{0,32})$/.exec(before);
      if (!match) {
        if (mentionState?.textarea === textarea) closeMentionMenu();
        return;
      }
      const query = match[1]!.toLowerCase();
      const atIdx = pos - match[1]!.length - 1;
      const options = getMentionCandidates().filter(
        (c) => c.handle.includes(query) || c.name.toLowerCase().includes(query),
      );
      if (options.length === 0) {
        closeMentionMenu();
        return;
      }
      mentionState = { textarea, startIdx: atIdx, endIdx: pos, options: options.slice(0, 8), selectedIdx: 0 };
      renderMentionMenu();
    });
    textarea.addEventListener("keydown", (ev) => {
      if (!mentionState || mentionState.textarea !== textarea) return;
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        mentionState.selectedIdx = (mentionState.selectedIdx + 1) % mentionState.options.length;
        renderMentionMenu();
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        mentionState.selectedIdx =
          (mentionState.selectedIdx - 1 + mentionState.options.length) % mentionState.options.length;
        renderMentionMenu();
      } else if ((ev.key === "Enter" || ev.key === "Tab") && !ev.metaKey && !ev.ctrlKey) {
        ev.preventDefault();
        applyMention(mentionState.options[mentionState.selectedIdx]!.handle);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        closeMentionMenu();
      }
    });
    textarea.addEventListener("blur", () => {
      setTimeout(() => {
        if (mentionState?.textarea === textarea) closeMentionMenu();
      }, 140);
    });
  };
  attachMentionAutocomplete(composerTa);

  /* ----------------------------- Emoji Picker ----------------------------- */

  const openEmojiPop = (path: string, currentReactions: Record<string, string[]>, anchorEl: HTMLElement) => {
    const rect = anchorEl.getBoundingClientRect();
    activeEmojiTarget = { path, currentReactions };
    emojiPop.style.top = `${Math.min(window.innerHeight - 130, rect.bottom + 6)}px`;
    emojiPop.style.left = `${Math.max(8, Math.min(window.innerWidth - 246, rect.left - 160))}px`;
    emojiPop.classList.add("open");
    emojiInput.value = "";
    setTimeout(() => emojiInput.focus(), 10);
  };

  const closeEmojiPop = () => {
    activeEmojiTarget = null;
    emojiPop.classList.remove("open");
  };

  /* ----------------------------- Frame Sync & Layout ----------------------------- */

  const syncFrame = () => {
    const openOnRoute = [...threadsById.values()]
      .filter((t) => (t.data.status || "open") === "open" && (t.data.route || "/") === activeRoute)
      .sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""))
      .map((t) => {
        const author = (t.data.author as CommentAuthorData | undefined) ?? {};
        return {
          id: t.id,
          anchor: (t.data.anchor as AnchorData | undefined) ?? { type: "page" },
          authorId: author.id || t.ownerId || t.id,
          authorName: author.agentName || author.name || t.ownerId || "Member",
          body: String(t.data.body || ""),
          mentionsAgent: threadMentionsAgent(t),
        };
      });
    postToFrame({
      type: SITE_COMMENTS_SYNC_MESSAGE,
      threads: openOnRoute,
      activeThreadId,
      hoveredThreadId,
      keepDraft: pendingComposer !== null,
    });
  };

  const setDrawerOpen = (next: boolean) => {
    drawerOpen = next;
    drawer.classList.toggle("open", drawerOpen);
    toggleDrawerBtn.classList.toggle("active", drawerOpen);
    controlsHost.toggleAttribute("data-drawer-open", drawerOpen);
    // Scoot the main site iframe over on desktop (>= 820px via pages.ts CSS).
    document.documentElement.style.setProperty(
      "--flamingo-comments-drawer-width",
      drawerOpen ? `${DRAWER_WIDTH_PX}px` : "0px",
    );
    if (drawerOpen) renderDrawer();
  };

  const openThread = (threadId: string) => {
    const t = threadsById.get(threadId);
    if (t) activeTab = (t.data.status || "open") === "resolved" ? "resolved" : "open";
    activeThreadId = threadId;
    setDrawerOpen(true);
    renderDrawer();
    syncFrame();
    const card = drawerList.querySelector(`[data-thread-id="${CSS.escape(threadId)}"]`);
    card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };

  const openComposer = (anchor: AnchorData, x: number, y: number) => {
    pendingComposer = { anchor, x, y };
    composerQuote.replaceChildren();
    if (anchor.type === "text") {
      composerQuote.className = "composer-quote";
      composerQuote.textContent = `“${anchor.exact || ""}”`;
    } else if (anchor.type === "point") {
      composerQuote.className = "composer-quote pin";
      composerQuote.append(svgIcon(ICONS.pin, 12), document.createTextNode(anchor.label || "Pinned visual"));
    } else {
      composerQuote.className = "composer-quote page";
      composerQuote.append(svgIcon(ICONS.page, 12), document.createTextNode(`Page: ${activeRoute}`));
    }
    const maxRight = drawerOpen && window.innerWidth >= 820 ? window.innerWidth - DRAWER_WIDTH_PX : window.innerWidth;
    composer.style.left = `${Math.max(12, Math.min(maxRight - 332, x))}px`;
    composer.style.top = `${Math.max(52, Math.min(window.innerHeight - 190, y))}px`;
    composerTa.value = "";
    composer.classList.add("open");
    setTimeout(() => composerTa.focus(), 10);
  };

  const closeComposer = () => {
    pendingComposer = null;
    composer.classList.remove("open");
    closeMentionMenu();
    syncFrame();
  };

  const submitComposer = async () => {
    if (!pendingComposer) return;
    const body = composerTa.value.trim();
    if (!body) return;
    const anchor = pendingComposer.anchor;
    composerPost.disabled = true;
    try {
      const created = await apiRequest<RecordEnvelope>("POST", { route: activeRoute, anchor, body });
      ingestRecord(created);
      closeComposer();
      openThread(created.id);
      renderAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to post comment");
    } finally {
      composerPost.disabled = false;
    }
  };

  const submitReply = async (threadId: string, textarea: HTMLTextAreaElement, btn: HTMLButtonElement) => {
    const body = textarea.value.trim();
    if (!body) return;
    btn.disabled = true;
    try {
      const created = await apiRequest<RecordEnvelope>("POST", { threadId, body });
      ingestRecord(created);
      textarea.value = "";
      textarea.style.height = "";
      renderAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to post reply");
    } finally {
      btn.disabled = false;
    }
  };

  const toggleResolve = async (thread: RecordEnvelope) => {
    const nextStatus = (thread.data.status || "open") === "resolved" ? "open" : "resolved";
    try {
      const updated = await apiRequest<RecordEnvelope>("PATCH", { path: thread.path, patch: { status: nextStatus } });
      ingestRecord(updated);
      renderAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to update comment");
    }
  };

  const toggleReaction = async (
    path: string,
    existingReactions: Record<string, string[]>,
    emoji: string,
  ) => {
    const uid = config.viewer.uid;
    if (!uid) {
      showToast("Sign in to react to comments.");
      return;
    }
    const cleanEmoji = emoji.trim().slice(0, 32);
    if (!cleanEmoji) return;
    const nextReactions: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(existingReactions || {})) {
      if (Array.isArray(v)) nextReactions[k] = [...v];
    }
    const list = nextReactions[cleanEmoji] ? [...nextReactions[cleanEmoji]] : [];
    const idx = list.indexOf(uid);
    if (idx >= 0) list.splice(idx, 1);
    else list.push(uid);
    if (list.length > 0) nextReactions[cleanEmoji] = list;
    else delete nextReactions[cleanEmoji];

    try {
      const updated = await apiRequest<RecordEnvelope>("PATCH", { path, patch: { reactions: nextReactions } });
      ingestRecord(updated);
      renderAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to update reaction");
    }
  };

  const saveEdit = async (path: string, body: string) => {
    const trimmed = body.trim();
    if (!trimmed) return;
    try {
      const updated = await apiRequest<RecordEnvelope>("PATCH", { path, patch: { body: trimmed } });
      ingestRecord(updated);
      editingTarget = null;
      renderAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to edit comment");
    }
  };

  const deleteItem = async (rec: RecordEnvelope) => {
    try {
      await apiRequest("DELETE", { path: rec.path });
      removeRecord(rec);
      renderAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to delete comment");
    }
  };

  const renderFormattedBody = (container: HTMLElement, text: string) => {
    container.replaceChildren();
    const re = /(@[a-zA-Z0-9][a-zA-Z0-9_.-]{0,47})/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) container.append(document.createTextNode(text.slice(last, m.index)));
      const span = document.createElement("span");
      const token = m[1]!;
      span.className = `mention${isKnownAgentHandle(token.slice(1)) ? " agent" : ""}`;
      span.textContent = token;
      container.append(span);
      last = m.index + token.length;
    }
    if (last < text.length) container.append(document.createTextNode(text.slice(last)));
  };

  const renderReactionsBar = (rec: RecordEnvelope): HTMLElement | null => {
    const reactions = (rec.data.reactions as Record<string, string[]> | undefined) ?? {};
    const entries = Object.entries(reactions).filter(([, users]) => Array.isArray(users) && users.length > 0);
    if (entries.length === 0) return null;

    const bar = document.createElement("div");
    bar.className = "reactions";
    const uid = config.viewer.uid;
    for (const [emoji, users] of entries) {
      const pill = document.createElement("button");
      pill.type = "button";
      const mine = Boolean(uid && users.includes(uid));
      pill.className = `react-pill${mine ? " mine" : ""}`;
      pill.textContent = `${emoji} ${users.length}`;
      pill.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void toggleReaction(rec.path, reactions, emoji);
      });
      bar.append(pill);
    }
    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "react-add";
    addBtn.title = "Add reaction";
    addBtn.append(svgIcon(ICONS.smilePlus, 13));
    addBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openEmojiPop(rec.path, reactions, addBtn);
    });
    bar.append(addBtn);
    return bar;
  };

  const canEditOrDelete = (rec: RecordEnvelope): boolean => {
    if (config.viewerIsOwner) return true;
    return Boolean(config.viewer.uid && rec.ownerId && config.viewer.uid === rec.ownerId);
  };

  const renderMessageBlock = (rec: RecordEnvelope, isRoot: boolean): HTMLElement => {
    const wrap = document.createElement("div");
    wrap.className = "msg";
    const author = (rec.data.author as CommentAuthorData | undefined) ?? {};
    const displayName = author.agentName || author.name || rec.ownerId || "Member";
    const isAgent = author.type === "agent" || Boolean(author.agentName);
    const reactions = (rec.data.reactions as Record<string, string[]> | undefined) ?? {};

    const head = document.createElement("div");
    head.className = "msg-head";
    const left = document.createElement("div");
    left.className = "msg-author";
    const av = document.createElement("span");
    av.className = "avatar";
    av.style.background = colorForId(author.id || rec.ownerId || rec.id);
    av.textContent = initialsFor(displayName);
    const nameEl = document.createElement("span");
    nameEl.className = "author-name";
    nameEl.textContent = displayName;
    left.append(av, nameEl);
    if (isAgent) {
      const badge = document.createElement("span");
      badge.className = "agent-pill";
      badge.textContent = "Agent";
      left.append(badge);
    }
    const timeEl = document.createElement("span");
    timeEl.className = "time";
    timeEl.textContent = relativeTime(rec.createdAt);
    left.append(timeEl);

    // Floating hover toolbar (Notion + Linear pattern)
    const tools = document.createElement("div");
    tools.className = "msg-tools";

    const reactBtn = document.createElement("button");
    reactBtn.type = "button";
    reactBtn.className = "tool-btn";
    reactBtn.title = "Add reaction";
    reactBtn.append(svgIcon(ICONS.smilePlus, 13));
    reactBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openEmojiPop(rec.path, reactions, reactBtn);
    });
    tools.append(reactBtn);

    if (isRoot) {
      const isResolved = (rec.data.status || "open") === "resolved";
      const resBtn = document.createElement("button");
      resBtn.type = "button";
      resBtn.className = "tool-btn resolve";
      resBtn.title = isResolved ? "Reopen thread" : "Resolve thread";
      resBtn.append(svgIcon(isResolved ? ICONS.reopen : ICONS.checkCircle, 13));
      resBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void toggleResolve(rec);
      });
      tools.append(resBtn);
    }
    if (canEditOrDelete(rec)) {
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "tool-btn";
      editBtn.title = "Edit";
      editBtn.append(svgIcon(ICONS.edit, 13));
      editBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        editingTarget = { path: rec.path, body: String(rec.data.body || "") };
        renderDrawer();
      });
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "tool-btn danger";
      delBtn.title = "Delete";
      delBtn.append(svgIcon(ICONS.trash, 13));
      delBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void deleteItem(rec);
      });
      tools.append(editBtn, delBtn);
    }
    head.append(left, tools);
    wrap.append(head);

    if (editingTarget && editingTarget.path === rec.path) {
      const editWrap = document.createElement("div");
      editWrap.style.cssText = "padding-left:28px;display:flex;flex-direction:column;gap:6px;";
      const editTa = document.createElement("textarea");
      editTa.className = "ta";
      editTa.style.minHeight = "44px";
      editTa.value = editingTarget.body;
      attachMentionAutocomplete(editTa);
      const row = document.createElement("div");
      row.className = "row";
      row.style.justifyContent = "flex-end";
      const cancelB = document.createElement("button");
      cancelB.type = "button";
      cancelB.className = "btn-secondary";
      cancelB.textContent = "Cancel";
      cancelB.addEventListener("click", () => {
        editingTarget = null;
        renderDrawer();
      });
      const saveB = document.createElement("button");
      saveB.type = "button";
      saveB.className = "btn-primary";
      saveB.textContent = "Save";
      saveB.addEventListener("click", () => void saveEdit(rec.path, editTa.value));
      row.append(cancelB, saveB);
      editWrap.append(editTa, row);
      wrap.append(editWrap);
    } else {
      const bodyEl = document.createElement("div");
      bodyEl.className = "msg-body";
      renderFormattedBody(bodyEl, String(rec.data.body || ""));
      wrap.append(bodyEl);
    }

    const reactionsBar = renderReactionsBar(rec);
    if (reactionsBar) wrap.append(reactionsBar);
    return wrap;
  };

  const renderBadge = () => {
    let openOnRoute = 0;
    for (const t of threadsById.values()) {
      if ((t.data.status || "open") === "open" && (t.data.route || "/") === activeRoute) openOnRoute++;
    }
    countBadge.textContent = String(openOnRoute);
    countBadge.className = `badge${openOnRoute === 0 ? " zero" : ""}`;
  };

  const renderDrawer = () => {
    const allThreads = [...threadsById.values()];
    const scoped =
      scopeFilter === "page" ? allThreads.filter((t) => (t.data.route || "/") === activeRoute) : allThreads;
    const openCount = scoped.filter((t) => (t.data.status || "open") === "open").length;
    const resolvedCount = scoped.filter((t) => (t.data.status || "open") === "resolved").length;

    openTabBtn.textContent = `Open (${openCount})`;
    openTabBtn.classList.toggle("active", activeTab === "open");
    resolvedTabBtn.textContent = `Resolved (${resolvedCount})`;
    resolvedTabBtn.classList.toggle("active", activeTab === "resolved");
    scopeBtn.textContent = scopeFilter === "page" ? "This page" : "All pages";

    const visible = scoped
      .filter((t) => ((t.data.status || "open") === "resolved" ? "resolved" : "open") === activeTab)
      .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));

    drawerList.replaceChildren();
    if (visible.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty";
      const iconWrap = document.createElement("div");
      iconWrap.className = "empty-icon";
      iconWrap.append(svgIcon(ICONS.comment, 16));
      const msg = document.createElement("div");
      msg.textContent =
        activeTab === "open"
          ? "No open comments yet. Select text on the page or hover a diagram to drop a pin."
          : "No resolved comments.";
      empty.append(iconWrap, msg);
      drawerList.append(empty);
      return;
    }

    const viewerName = config.viewer.name || config.viewer.uid || "You";

    for (const thread of visible) {
      const card = document.createElement("div");
      card.className = `card${thread.id === activeThreadId ? " active" : ""}`;
      card.setAttribute("data-thread-id", thread.id);
      card.addEventListener("mouseenter", () => {
        hoveredThreadId = thread.id;
        syncFrame();
      });
      card.addEventListener("mouseleave", () => {
        if (hoveredThreadId === thread.id) hoveredThreadId = null;
        syncFrame();
      });

      const anchor = (thread.data.anchor as AnchorData | undefined) ?? { type: "page" };
      const focusAndScrollThread = () => {
        activeThreadId = thread.id;
        const threadRoute = String(thread.data.route || "/");
        if (threadRoute !== activeRoute) {
          pendingScrollTarget = { threadId: thread.id, anchor };
          const normalized = threadRoute.startsWith("/") ? threadRoute : `/${threadRoute}`;
          frame.src = `${config.sandboxBase}${normalized}`;
        } else {
          postToFrame({ type: SITE_COMMENTS_SCROLL_MESSAGE, threadId: thread.id, anchor });
        }
        renderDrawer();
        syncFrame();
      };

      card.addEventListener("click", (ev) => {
        const target = ev.target instanceof Element ? ev.target : null;
        if (target?.closest("button, textarea, input, a, .reply-wrap, .msg-tools")) return;
        const shadowGetSel = (shadow as ShadowRoot & { getSelection?: () => Selection | null }).getSelection;
        const sel = shadowGetSel ? shadowGetSel.call(shadow) : window.getSelection();
        if (sel && !sel.isCollapsed && sel.toString().trim()) return;
        focusAndScrollThread();
      });

      const anchorEl = document.createElement("div");
      anchorEl.className = `card-anchor${anchor.type === "point" ? " point" : anchor.type === "page" ? " page" : ""}`;
      const anchorLeft = document.createElement("span");
      anchorLeft.className = "anchor-left";
      if (anchor.type === "point") anchorLeft.append(svgIcon(ICONS.pin, 12));
      else if (anchor.type === "page") anchorLeft.append(svgIcon(ICONS.page, 12));
      const anchorTxt = document.createElement("span");
      anchorTxt.className = "anchor-text";
      if (anchor.type === "text") anchorTxt.textContent = `“${anchor.exact || ""}”`;
      else if (anchor.type === "point") anchorTxt.textContent = anchor.label || "Pinned visual";
      else anchorTxt.textContent = `Page: ${String(thread.data.route || "/")}`;
      anchorLeft.append(anchorTxt);
      anchorEl.append(anchorLeft);
      if (detachedThreads.has(thread.id)) {
        const det = document.createElement("span");
        det.className = "detached-tag";
        det.textContent = anchor.type === "point" ? "Moved" : "Edited";
        anchorEl.append(det);
      }
      card.append(anchorEl);
      card.append(renderMessageBlock(thread, true));

      const repliesMap = repliesByThread.get(thread.id);
      const replies = repliesMap
        ? [...repliesMap.values()].sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""))
        : [];
      if (replies.length > 0) {
        const repliesEl = document.createElement("div");
        repliesEl.className = "replies";
        for (const reply of replies) repliesEl.append(renderMessageBlock(reply, false));
        card.append(repliesEl);
      }

      const replyWrap = document.createElement("div");
      replyWrap.className = "reply-wrap";
      const selfAv = document.createElement("span");
      selfAv.className = "avatar";
      selfAv.style.background = colorForId(config.viewer.uid || "self");
      selfAv.textContent = initialsFor(viewerName);
      const replyBox = document.createElement("div");
      replyBox.className = "reply-box";
      const replyTa = document.createElement("textarea");
      replyTa.className = "reply-ta";
      replyTa.rows = 1;
      replyTa.placeholder = "Reply…";
      attachMentionAutocomplete(replyTa);
      const replyBtn = document.createElement("button");
      replyBtn.type = "button";
      replyBtn.className = "send-circle";
      replyBtn.title = "Send reply (Enter)";
      replyBtn.disabled = true;
      replyBtn.append(svgIcon(ICONS.send, 12));
      replyTa.addEventListener("input", () => {
        replyTa.style.height = "auto";
        replyTa.style.height = `${Math.min(110, replyTa.scrollHeight)}px`;
        replyBtn.disabled = !replyTa.value.trim();
      });
      replyBtn.addEventListener("click", () => void submitReply(thread.id, replyTa, replyBtn));
      replyTa.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && !ev.shiftKey && !mentionState) {
          ev.preventDefault();
          void submitReply(thread.id, replyTa, replyBtn);
        }
      });
      replyBox.append(replyTa, replyBtn);
      replyWrap.append(selfAv, replyBox);
      card.append(replyWrap);
      drawerList.append(card);
    }
  };

  const renderAll = () => {
    renderBadge();
    if (drawerOpen) renderDrawer();
    syncFrame();
  };

  /* ----------------------------- Wiring Events & LiveQuery ----------------------------- */

  toggleDrawerBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    setDrawerOpen(!drawerOpen);
  });
  closeDrawerBtn.addEventListener("click", () => setDrawerOpen(false));
  openTabBtn.addEventListener("click", () => {
    activeTab = "open";
    renderDrawer();
  });
  resolvedTabBtn.addEventListener("click", () => {
    activeTab = "resolved";
    renderDrawer();
  });
  scopeBtn.addEventListener("click", () => {
    scopeFilter = scopeFilter === "page" ? "all" : "page";
    renderDrawer();
  });
  pageCommentBtn.addEventListener("click", () => {
    const maxRight = drawerOpen && window.innerWidth >= 820 ? window.innerWidth - DRAWER_WIDTH_PX : window.innerWidth;
    openComposer({ type: "page" }, Math.max(24, maxRight - 344), 68);
  });
  composerCancel.addEventListener("click", closeComposer);
  composerPost.addEventListener("click", () => void submitComposer());
  composerTa.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !mentionState) {
      ev.preventDefault();
      void submitComposer();
    } else if (ev.key === "Escape" && !mentionState) {
      closeComposer();
    }
  });
  document.addEventListener("click", (ev) => {
    if (activeEmojiTarget && !ev.composedPath().includes(emojiPop)) closeEmojiPop();
  });
  window.addEventListener("flamingo:presence", ((ev: CustomEvent<{ viewers?: PresenceViewer[] }>) => {
    if (Array.isArray(ev.detail?.viewers)) presenceViewers = ev.detail.viewers;
  }) as EventListener);

  // Live recursive subscription over `flamingo:comments` (threads + one-level replies)
  const unsubscribe = http.subscribe(
    {
      op: "subscribe",
      subId: "flamingo-comments",
      collection: RESERVED_COMMENTS_COLLECTION,
      collectionGroup: false,
      recursive: true,
      limit: 100,
      includeInitial: true,
    },
    (frameMsg: LiveQueryServerFrame) => {
      if (frameMsg.op === "snapshot") {
        threadsById.clear();
        repliesByThread.clear();
        for (const rec of frameMsg.records) ingestRecord(rec);
        renderAll();
      } else if (frameMsg.op === "event") {
        if (frameMsg.event === "delete" || frameMsg.event === "leave") {
          removeRecord(frameMsg.record);
        } else {
          ingestRecord(frameMsg.record);
        }
        renderAll();
      }
    },
  );

  window.addEventListener("pagehide", () => unsubscribe());

  return {
    handleFrameMessage(message: Record<string, unknown>): boolean {
      switch (message.type) {
        case SITE_COMMENTS_READY_MESSAGE:
          syncFrame();
          if (pendingScrollTarget) {
            const target = pendingScrollTarget;
            pendingScrollTarget = null;
            setTimeout(() => {
              postToFrame({ type: SITE_COMMENTS_SCROLL_MESSAGE, threadId: target.threadId, anchor: target.anchor });
            }, 80);
          }
          return true;
        case SITE_COMMENTS_NEW_MESSAGE: {
          const rect = frame.getBoundingClientRect();
          const x = rect.left + (typeof message.x === "number" ? message.x : 40);
          const y = rect.top + (typeof message.y === "number" ? message.y : 60);
          const anchor = (message.anchor as AnchorData | undefined) ?? { type: "page" };
          openComposer(anchor, x, y);
          return true;
        }
        case SITE_COMMENTS_SELECT_MESSAGE:
          if (typeof message.threadId === "string") openThread(message.threadId);
          return true;
        case SITE_COMMENTS_HOVER_MESSAGE:
          hoveredThreadId = typeof message.threadId === "string" ? message.threadId : null;
          syncFrame();
          return true;
        case SITE_COMMENTS_DETACHED_MESSAGE:
          detachedThreads.clear();
          if (Array.isArray(message.threadIds)) {
            for (const id of message.threadIds) {
              if (typeof id === "string") detachedThreads.add(id);
            }
          }
          if (drawerOpen) renderDrawer();
          return true;
        default:
          return false;
      }
    },
    routeChanged(route: string): void {
      activeRoute = route;
      renderAll();
    },
  };
}
