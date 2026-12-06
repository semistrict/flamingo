/**
 * Shell-side Comments UI for hosted `flamingo:pages` sites (runs in the trusted Flamingo shell).
 *
 * - Docks `📍 Pin` and `💬 Comments (N)` buttons into `<flamingo-chrome slot="actions">`
 *   (or floats top-right when `hideChrome: true`).
 * - Subscribes recursively to `flamingo:comments` via LiveQuery for instant live updates.
 * - Renders inline composer, right-side slide-over drawer (Open / Resolved, This page / All pages),
 *   one-level Notion replies, any-emoji reactions on threads & replies, and `@` mention autocomplete
 *   populated automatically with active database agents and live org viewers.
 * - Coordinates with `/__flamingo/comments-frame.js` inside the sandboxed iframe via `postMessage`.
 */

import type { HttpTransport } from "@flamingo/client";
import {
  RESERVED_COMMENTS_COLLECTION,
  SITE_COMMENTS_DETACHED_MESSAGE,
  SITE_COMMENTS_HOVER_MESSAGE,
  SITE_COMMENTS_NEW_MESSAGE,
  SITE_COMMENTS_PIN_MODE_MESSAGE,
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

const QUICK_EMOJIS = ["👍", "❤️", "🎉", "👀", "🔥", "😄", "🚀", "🤔"];
const PALETTE = ["#f472b6", "#38bdf8", "#34d399", "#fbbf24", "#a78bfa", "#fb7185", "#2dd4bf", "#818cf8"];

function colorForId(id: string): string {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return PALETTE[Math.abs(h) % PALETTE.length]!;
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
  if (diff < 45) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 86400 * 14) return `${Math.floor(diff / 86400)}d ago`;
  return new Date(ts).toLocaleDateString();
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
  let pinMode = false;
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

  /* ----------------------------- Controls Pill (Top Bar or Floating) ----------------------------- */

  const controlsHost = document.createElement("flamingo-comments-controls");
  controlsHost.setAttribute("slot", "actions");
  const controlsShadow = controlsHost.attachShadow({ mode: "open" });
  const controlsStyle = document.createElement("style");
  controlsStyle.textContent = `
    :host {
      all: initial; display: inline-flex; align-items: center; gap: 6px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
      font-size: 12px; color: #f4f4f8;
    }
    :host([data-floating="1"]) {
      position: fixed; top: 10px; right: 12px; z-index: 2147483001; padding: 4px;
      border-radius: 999px; background: rgba(15, 16, 26, 0.92); backdrop-filter: blur(10px);
      border: 1px solid rgba(255, 255, 255, 0.14); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
    }
    .btn {
      all: unset; display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px;
      border-radius: 999px; background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(255, 255, 255, 0.12); color: #e4e6f2; font-size: 12px;
      font-weight: 500; cursor: pointer; user-select: none;
      transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
    }
    .btn:hover { background: rgba(255, 255, 255, 0.12); border-color: rgba(255, 255, 255, 0.24); }
    .btn.active { background: rgba(244, 114, 182, 0.22); border-color: rgba(244, 114, 182, 0.65); color: #fbcfe8; }
    .badge {
      display: inline-flex; align-items: center; justify-content: center; min-width: 17px; height: 17px;
      padding: 0 5px; border-radius: 999px; background: rgba(244, 114, 182, 0.28);
      color: #fdf2f8; font-size: 11px; font-weight: 700;
    }
    .badge.zero { background: rgba(255, 255, 255, 0.12); color: #a6abc4; }
  `;

  const pinBtn = document.createElement("button");
  pinBtn.type = "button";
  pinBtn.className = "btn";
  pinBtn.title = "Place a comment pin on a diagram, image, or visual (C)";
  pinBtn.textContent = "📍 Pin";

  const toggleDrawerBtn = document.createElement("button");
  toggleDrawerBtn.type = "button";
  toggleDrawerBtn.className = "btn";
  toggleDrawerBtn.title = "Toggle page comments";
  const countBadge = document.createElement("span");
  countBadge.className = "badge zero";
  countBadge.textContent = "0";
  const lbl = document.createElement("span");
  lbl.textContent = "💬 Comments";
  toggleDrawerBtn.append(lbl, countBadge);
  controlsShadow.append(controlsStyle, pinBtn, toggleDrawerBtn);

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
    :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif; font-size: 13px; color: #eceef7; }
    * { box-sizing: border-box; }
    .layer { position: fixed; inset: 0; pointer-events: none; }
    .composer {
      position: fixed; pointer-events: auto; width: 324px; max-width: calc(100vw - 24px);
      background: #141624; border: 1px solid rgba(255,255,255,0.16); border-radius: 12px;
      box-shadow: 0 18px 42px rgba(0,0,0,0.52); padding: 12px; display: none; flex-direction: column; gap: 8px;
    }
    .composer.open { display: flex; }
    .composer-quote {
      font-size: 11.5px; color: #c7cbe0; border-left: 2px solid #fbbf24; padding: 3px 8px;
      background: rgba(251,191,36,0.08); border-radius: 4px; overflow: hidden; text-overflow: ellipsis;
      display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
    }
    .composer-quote.pin { border-left-color: #f472b6; background: rgba(244,114,182,0.1); }
    .drawer {
      position: fixed; top: var(--flamingo-chrome-height, 0px); right: 0; bottom: 0; width: 376px;
      max-width: 94vw; background: rgba(15,16,26,0.97); backdrop-filter: blur(14px);
      border-left: 1px solid rgba(255,255,255,0.11); box-shadow: -12px 0 36px rgba(0,0,0,0.45);
      pointer-events: auto; display: flex; flex-direction: column; transform: translateX(100%);
      transition: transform 180ms ease;
    }
    .drawer.open { transform: translateX(0); }
    .drawer-header {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 12px 14px 10px; border-bottom: 1px solid rgba(255,255,255,0.08);
    }
    .drawer-title { font-size: 13.5px; font-weight: 700; color: #f8fafc; }
    .drawer-actions { display: flex; align-items: center; gap: 6px; }
    .icon-btn {
      all: unset; padding: 4px 8px; border-radius: 7px; background: rgba(255,255,255,0.06);
      border: 1px solid rgba(255,255,255,0.1); color: #d4d7e6; font-size: 11.5px; font-weight: 500; cursor: pointer;
    }
    .icon-btn:hover { background: rgba(255,255,255,0.13); color: #fff; }
    .icon-btn.primary { background: #ec4899; border-color: #f472b6; color: #fff; font-weight: 600; }
    .icon-btn.primary:hover { background: #db2777; }
    .drawer-bar {
      display: flex; align-items: center; justify-content: space-between; padding: 8px 14px;
      border-bottom: 1px solid rgba(255,255,255,0.07); gap: 8px;
    }
    .tabs { display: flex; gap: 4px; }
    .tab { all: unset; padding: 4px 10px; border-radius: 7px; font-size: 12px; color: #9ba0bc; cursor: pointer; }
    .tab.active { background: rgba(255,255,255,0.1); color: #fff; font-weight: 600; }
    .scope-btn {
      all: unset; font-size: 11px; color: #9ba0bc; cursor: pointer; padding: 3px 7px;
      border-radius: 6px; border: 1px solid rgba(255,255,255,0.09);
    }
    .scope-btn:hover { color: #fff; background: rgba(255,255,255,0.06); }
    .drawer-list { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
    .empty { padding: 28px 16px; text-align: center; color: #8b90ad; font-size: 12.5px; line-height: 1.5; }
    .card {
      background: rgba(255,255,255,0.035); border: 1px solid rgba(255,255,255,0.09);
      border-radius: 11px; padding: 11px; display: flex; flex-direction: column; gap: 8px;
    }
    .card.active { border-color: rgba(244,114,182,0.65); background: rgba(244,114,182,0.06); }
    .card-anchor {
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
      font-size: 11.5px; color: #cbd0e6; border-left: 2px solid #fbbf24; padding: 3px 8px;
      background: rgba(251,191,36,0.08); border-radius: 4px; cursor: pointer;
    }
    .card-anchor.point { border-left-color: #f472b6; background: rgba(244,114,182,0.1); }
    .card-anchor.page { border-left-color: #38bdf8; background: rgba(56,189,248,0.08); }
    .anchor-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
    .detached-tag {
      font-size: 10px; color: #fbbf24; background: rgba(251,191,36,0.14);
      padding: 1px 6px; border-radius: 999px; flex-shrink: 0;
    }
    .msg { display: flex; flex-direction: column; gap: 5px; }
    .msg-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
    .msg-author { display: flex; align-items: center; gap: 7px; min-width: 0; }
    .avatar {
      width: 21px; height: 21px; border-radius: 999px; display: inline-flex; align-items: center;
      justify-content: center; font-size: 9.5px; font-weight: 700; color: #0b0c14; flex-shrink: 0;
    }
    .author-name { font-size: 12px; font-weight: 600; color: #f4f5fa; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .agent-pill {
      font-size: 9.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em;
      padding: 1px 5px; border-radius: 999px; background: rgba(244,114,182,0.22);
      color: #fbcfe8; border: 1px solid rgba(244,114,182,0.35);
    }
    .time { font-size: 11px; color: #7e84a3; flex-shrink: 0; }
    .msg-tools { display: flex; align-items: center; gap: 4px; }
    .mini-btn { all: unset; font-size: 11px; color: #8f95b2; padding: 2px 5px; border-radius: 5px; cursor: pointer; }
    .mini-btn:hover { background: rgba(255,255,255,0.09); color: #fff; }
    .mini-btn.resolve { color: #34d399; }
    .mini-btn.danger:hover { color: #fb7185; }
    .msg-body { font-size: 12.5px; line-height: 1.48; color: #e4e6f2; white-space: pre-wrap; word-break: break-word; }
    .mention { padding: 0 4px; border-radius: 4px; background: rgba(56,189,248,0.16); color: #7dd3fc; font-weight: 600; }
    .mention.agent { background: rgba(244,114,182,0.2); color: #f9a8d4; }
    .reactions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
    .react-pill {
      all: unset; display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px;
      border-radius: 999px; font-size: 11.5px; background: rgba(255,255,255,0.06);
      border: 1px solid rgba(255,255,255,0.1); color: #d8dbea; cursor: pointer;
    }
    .react-pill:hover { background: rgba(255,255,255,0.12); }
    .react-pill.mine { background: rgba(244,114,182,0.18); border-color: rgba(244,114,182,0.55); color: #fdf2f8; }
    .react-add {
      all: unset; display: inline-flex; align-items: center; justify-content: center; padding: 2px 6px;
      border-radius: 999px; font-size: 11px; color: #8f95b2; border: 1px dashed rgba(255,255,255,0.15); cursor: pointer;
    }
    .react-add:hover { color: #fff; border-color: rgba(255,255,255,0.35); }
    .replies { display: flex; flex-direction: column; gap: 8px; padding-left: 10px; border-left: 2px solid rgba(255,255,255,0.08); margin-top: 2px; }
    .ta {
      width: 100%; min-height: 54px; max-height: 160px; resize: vertical; border-radius: 8px;
      border: 1px solid rgba(255,255,255,0.14); background: rgba(8,9,16,0.72); color: #f4f5fa;
      font-family: inherit; font-size: 12.5px; line-height: 1.45; padding: 7px 9px; outline: none;
    }
    .ta:focus { border-color: rgba(244,114,182,0.65); }
    .ta.compact { min-height: 36px; }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
    .hint { font-size: 10.5px; color: #7e84a3; }
    .mention-menu {
      position: fixed; pointer-events: auto; min-width: 210px; max-width: 290px; background: #141626;
      border: 1px solid rgba(255,255,255,0.16); border-radius: 10px; box-shadow: 0 12px 28px rgba(0,0,0,0.5);
      padding: 4px; display: none; flex-direction: column; gap: 2px; z-index: 20;
    }
    .mention-menu.open { display: flex; }
    .mention-opt {
      all: unset; display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 6px 8px; border-radius: 7px; cursor: pointer; font-size: 12px; color: #e4e6f2;
    }
    .mention-opt:hover, .mention-opt.selected { background: rgba(244,114,182,0.18); color: #fff; }
    .emoji-pop {
      position: fixed; pointer-events: auto; background: #141626; border: 1px solid rgba(255,255,255,0.16);
      border-radius: 10px; box-shadow: 0 12px 30px rgba(0,0,0,0.52); padding: 8px; display: none;
      flex-direction: column; gap: 6px; width: 236px; z-index: 25;
    }
    .emoji-pop.open { display: flex; }
    .emoji-grid { display: flex; flex-wrap: wrap; gap: 4px; }
    .emoji-btn {
      all: unset; width: 28px; height: 28px; border-radius: 7px; display: inline-flex;
      align-items: center; justify-content: center; font-size: 15px; cursor: pointer;
    }
    .emoji-btn:hover { background: rgba(255,255,255,0.12); }
    .emoji-input {
      width: 100%; padding: 5px 8px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.14);
      background: rgba(8,9,16,0.72); color: #f4f5fa; font-size: 12px; outline: none;
    }
    .emoji-input:focus { border-color: rgba(244,114,182,0.65); }
    .toast {
      position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%); pointer-events: auto;
      padding: 7px 14px; border-radius: 999px; background: #2b1422;
      border: 1px solid rgba(251,113,133,0.55); color: #fecdd3; font-size: 12px; display: none;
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
  composerTa.placeholder = "Add a comment… type @ to mention an agent or teammate";
  const composerRow = document.createElement("div");
  composerRow.className = "row";
  const composerHint = document.createElement("span");
  composerHint.className = "hint";
  composerHint.textContent = "⌘↵ to post";
  const composerBtns = document.createElement("div");
  composerBtns.className = "drawer-actions";
  const composerCancel = document.createElement("button");
  composerCancel.type = "button";
  composerCancel.className = "icon-btn";
  composerCancel.textContent = "Cancel";
  const composerPost = document.createElement("button");
  composerPost.type = "button";
  composerPost.className = "icon-btn primary";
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
  pageCommentBtn.className = "icon-btn";
  pageCommentBtn.textContent = "+ Page";
  pageCommentBtn.title = "Add a general comment on this page";
  const closeDrawerBtn = document.createElement("button");
  closeDrawerBtn.type = "button";
  closeDrawerBtn.className = "icon-btn";
  closeDrawerBtn.textContent = "✕";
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
      r.style.cssText = "display:inline-flex;align-items:center;gap:5px;font-size:11px;color:#9ba0bc;";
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
    emojiPop.style.left = `${Math.max(8, Math.min(window.innerWidth - 246, rect.left - 40))}px`;
    emojiPop.classList.add("open");
    emojiInput.value = "";
    setTimeout(() => emojiInput.focus(), 10);
  };

  const closeEmojiPop = () => {
    activeEmojiTarget = null;
    emojiPop.classList.remove("open");
  };

  /* ----------------------------- Frame Sync & Rendering ----------------------------- */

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

  const setPinMode = (next: boolean) => {
    pinMode = next;
    pinBtn.classList.toggle("active", pinMode);
    postToFrame({ type: SITE_COMMENTS_PIN_MODE_MESSAGE, enabled: pinMode });
  };

  const setDrawerOpen = (next: boolean) => {
    drawerOpen = next;
    drawer.classList.toggle("open", drawerOpen);
    toggleDrawerBtn.classList.toggle("active", drawerOpen);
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
    if (anchor.type === "text") {
      composerQuote.className = "composer-quote";
      composerQuote.textContent = `“${anchor.exact || ""}”`;
    } else if (anchor.type === "point") {
      composerQuote.className = "composer-quote pin";
      composerQuote.textContent = `📍 ${anchor.label || "Pinned point"}`;
    } else {
      composerQuote.className = "composer-quote";
      composerQuote.textContent = `Page comment (${activeRoute})`;
    }
    composer.style.left = `${Math.max(12, Math.min(window.innerWidth - 340, x))}px`;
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

  const renderReactionsBar = (rec: RecordEnvelope): HTMLElement => {
    const bar = document.createElement("div");
    bar.className = "reactions";
    const reactions = (rec.data.reactions as Record<string, string[]> | undefined) ?? {};
    const uid = config.viewer.uid;
    for (const [emoji, users] of Object.entries(reactions)) {
      if (!Array.isArray(users) || users.length === 0) continue;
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
    addBtn.textContent = "+😊";
    addBtn.title = "Add reaction";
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

    const tools = document.createElement("div");
    tools.className = "msg-tools";
    if (isRoot) {
      const resBtn = document.createElement("button");
      resBtn.type = "button";
      resBtn.className = "mini-btn resolve";
      resBtn.textContent = (rec.data.status || "open") === "resolved" ? "Reopen" : "✓ Resolve";
      resBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void toggleResolve(rec);
      });
      tools.append(resBtn);
    }
    if (canEditOrDelete(rec)) {
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "mini-btn";
      editBtn.textContent = "Edit";
      editBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        editingTarget = { path: rec.path, body: String(rec.data.body || "") };
        renderDrawer();
      });
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "mini-btn danger";
      delBtn.textContent = "Del";
      delBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void deleteItem(rec);
      });
      tools.append(editBtn, delBtn);
    }
    head.append(left, tools);
    wrap.append(head);

    if (editingTarget && editingTarget.path === rec.path) {
      const editTa = document.createElement("textarea");
      editTa.className = "ta compact";
      editTa.value = editingTarget.body;
      attachMentionAutocomplete(editTa);
      const row = document.createElement("div");
      row.className = "row";
      const cancelB = document.createElement("button");
      cancelB.type = "button";
      cancelB.className = "icon-btn";
      cancelB.textContent = "Cancel";
      cancelB.addEventListener("click", () => {
        editingTarget = null;
        renderDrawer();
      });
      const saveB = document.createElement("button");
      saveB.type = "button";
      saveB.className = "icon-btn primary";
      saveB.textContent = "Save";
      saveB.addEventListener("click", () => void saveEdit(rec.path, editTa.value));
      row.append(cancelB, saveB);
      wrap.append(editTa, row);
    } else {
      const bodyEl = document.createElement("div");
      bodyEl.className = "msg-body";
      renderFormattedBody(bodyEl, String(rec.data.body || ""));
      wrap.append(bodyEl);
    }

    wrap.append(renderReactionsBar(rec));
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
      empty.textContent =
        activeTab === "open"
          ? "No open comments yet. Select text on the page or click 📍 Pin (or press C) to drop a pin on a diagram or visual."
          : "No resolved comments.";
      drawerList.append(empty);
      return;
    }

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
      const anchorEl = document.createElement("div");
      anchorEl.className = `card-anchor${anchor.type === "point" ? " point" : anchor.type === "page" ? " page" : ""}`;
      const anchorTxt = document.createElement("span");
      anchorTxt.className = "anchor-text";
      if (anchor.type === "text") anchorTxt.textContent = `“${anchor.exact || ""}”`;
      else if (anchor.type === "point") anchorTxt.textContent = `📍 ${anchor.label || "Pinned visual"}`;
      else anchorTxt.textContent = `Page: ${String(thread.data.route || "/")}`;
      anchorEl.append(anchorTxt);
      if (detachedThreads.has(thread.id)) {
        const det = document.createElement("span");
        det.className = "detached-tag";
        det.textContent = anchor.type === "point" ? "Element moved" : "Text edited";
        anchorEl.append(det);
      }
      anchorEl.addEventListener("click", () => {
        activeThreadId = thread.id;
        postToFrame({ type: SITE_COMMENTS_SCROLL_MESSAGE, threadId: thread.id });
        renderDrawer();
        syncFrame();
      });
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

      const replyBox = document.createElement("div");
      replyBox.style.cssText = "display:flex;flex-direction:column;gap:5px;margin-top:2px;";
      const replyTa = document.createElement("textarea");
      replyTa.className = "ta compact";
      replyTa.placeholder = "Reply… (@ to mention)";
      attachMentionAutocomplete(replyTa);
      const replyRow = document.createElement("div");
      replyRow.className = "row";
      const replyHint = document.createElement("span");
      replyHint.className = "hint";
      replyHint.textContent = "⌘↵ to reply";
      const replyBtn = document.createElement("button");
      replyBtn.type = "button";
      replyBtn.className = "icon-btn";
      replyBtn.textContent = "Reply";
      replyBtn.addEventListener("click", () => void submitReply(thread.id, replyTa, replyBtn));
      replyTa.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
          ev.preventDefault();
          void submitReply(thread.id, replyTa, replyBtn);
        }
      });
      replyRow.append(replyHint, replyBtn);
      replyBox.append(replyTa, replyRow);
      card.append(replyBox);
      drawerList.append(card);
    }
  };

  const renderAll = () => {
    renderBadge();
    if (drawerOpen) renderDrawer();
    syncFrame();
  };

  /* ----------------------------- Wiring Events & LiveQuery ----------------------------- */

  pinBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    setPinMode(!pinMode);
  });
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
    openComposer({ type: "page" }, Math.max(24, window.innerWidth - 710), 72);
  });
  composerCancel.addEventListener("click", closeComposer);
  composerPost.addEventListener("click", () => void submitComposer());
  composerTa.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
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
          if (pinMode) postToFrame({ type: SITE_COMMENTS_PIN_MODE_MESSAGE, enabled: true });
          return true;
        case SITE_COMMENTS_NEW_MESSAGE: {
          const rect = frame.getBoundingClientRect();
          const x = rect.left + (typeof message.x === "number" ? message.x : 40);
          const y = rect.top + (typeof message.y === "number" ? message.y : 60);
          const anchor = (message.anchor as AnchorData | undefined) ?? { type: "page" };
          setPinMode(false);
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
        case SITE_COMMENTS_PIN_MODE_MESSAGE:
          pinMode = Boolean(message.enabled);
          pinBtn.classList.toggle("active", pinMode);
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
