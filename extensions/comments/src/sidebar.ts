/**
 * Comments Extension sidebar & live controller (`sidebar.html`).
 *
 * Runs completely inside an opaque-origin sandbox iframe (`/sandbox-ext/<token>/sidebar.html`)
 * and talks exclusively through `@flamingo/extension-sdk` Cap'n Web capabilities:
 *  - `ext.database()` -> attenuated `ext:comments/*` database capability + `actors()`
 *  - `ext.subscribe()` -> recursive LiveQuery over `ext:comments` (threads, replies, per-user reactions)
 *  - `ext.page()` -> Shell-mediated Page Bridge (selection action, bottom-right diagram pin, highlights, markers, scroll)
 *  - `ext.ui()` -> topbar badge, push-aside desktop sidebar, and floating composer popover
 */

import {
  connectExtensionHost,
  type PageAnchor,
  type PageHighlightRangeSpec,
  type PageMarkerSpec,
  type PagePointAnchor,
  type PageTextAnchor,
} from "@flamingo/extension-sdk";
import {
  slugifyMentionHandle,
  type DatabaseAgentInfo,
  type LiveQueryServerFrame,
  type PresenceViewer,
  type RecordEnvelope,
} from "@flamingo/protocol";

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
  checkCircle: ["M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z", "M5.5 8.15 7.2 9.85 10.6 6.4"],
  reopen: ["M3.5 7.5A4.75 4.75 0 1 1 4.9 11.1", "M3.5 4.25V7.5H6.75"],
  smilePlus: [
    "M8 13.75A5.75 5.75 0 1 1 13.75 8",
    "M5.75 9.5c.6.8 1.35 1.2 2.25 1.2.9 0 1.65-.4 2.25-1.2",
    "M6 6.5h.01",
    "M10 6.5h.01",
    "M12.5 10.5v3.5",
    "M10.75 12.25h3.5",
  ],
  edit: ["M11.35 2.65a1.5 1.5 0 0 1 2.12 2.12L6.2 12.04l-3.05.93.93-3.05 7.27-7.27Z"],
  trash: [
    "M3.25 4.5h9.5",
    "M6.25 4.5V3.25A.75.75 0 0 1 7 2.5h2a.75.75 0 0 1 .75.75V4.5",
    "M4.5 4.5l.6 8.2a1 1 0 0 0 1 .93h3.8a1 1 0 0 0 1-.93l.6-8.2",
  ],
  send: ["M8 12.25V3.75", "M4.5 7.25 8 3.75l3.5 3.5"],
  page: ["M4 2.5h5.25L12.5 5.75V13.5H4V2.5Z", "M9.25 2.5v3.25H12.5"],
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

function extractMentions(body: string): string[] {
  const found = new Set<string>();
  const re = /(?:^|[\s(])@([a-zA-Z0-9][a-zA-Z0-9_.-]{0,47})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    found.add(slugifyMentionHandle(m[1]!));
  }
  return [...found];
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

function formatError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } };
    if (parsed?.error?.message) return parsed.error.message;
  } catch {
    // plain message
  }
  return raw;
}

async function main() {
  const ext = connectExtensionHost();
  const info = await ext.info();
  const db = ext.database();
  const ui = ext.ui();
  const page = ext.page();
  const NS = info.namespace; // "ext:comments"

  let activeRoute = await page.route();
  let dbAgents: DatabaseAgentInfo[] = await db.actors().catch(() => []);
  let presenceViewers: PresenceViewer[] = await ext.presence().catch(() => []);

  const threadsById = new Map<string, RecordEnvelope>();
  const repliesByThread = new Map<string, Map<string, RecordEnvelope>>();
  // Per-target reaction docs: targetPath ("ext:comments/t1" or "ext:comments/t1/replies/r1") -> Map<uid, emojis[]>
  const reactionsByTarget = new Map<string, Map<string, string[]>>();
  const detachedIds = new Set<string>();

  let activeTab: "open" | "resolved" = "open";
  let scopeFilter: "page" | "all" = "page";
  let activeThreadId: string | null = null;
  let hoveredThreadId: string | null = null;
  let draftAnchor: PageAnchor | null = null;
  let editingTarget: { path: string; body: string } | null = null;
  let activeEmojiTarget: { targetPath: string } | null = null;

  /* ----------------------------- DOM Shell ----------------------------- */

  const drawerHeader = document.getElementById("drawer-header")!;
  const drawerBar = document.getElementById("drawer-bar")!;
  const drawerList = document.getElementById("drawer-list")!;
  const mentionMenu = document.getElementById("mention-menu")!;
  const emojiPop = document.getElementById("emoji-pop")!;
  const toastEl = document.getElementById("toast")!;

  const titleEl = document.createElement("div");
  titleEl.className = "drawer-title";
  titleEl.textContent = "Comments";
  const headerActions = document.createElement("div");
  headerActions.className = "drawer-actions";
  const pageCommentBtn = document.createElement("button");
  pageCommentBtn.type = "button";
  pageCommentBtn.className = "ghost-btn";
  pageCommentBtn.title = "Add a general comment on this page";
  pageCommentBtn.append(svgIcon(ICONS.plus, 13), document.createTextNode("Comment"));
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "ghost-btn icon-only";
  closeBtn.title = "Close comments";
  closeBtn.append(svgIcon(ICONS.close, 14));
  closeBtn.addEventListener("click", () => void ui.closeSidebar());
  headerActions.append(pageCommentBtn, closeBtn);
  drawerHeader.append(titleEl, headerActions);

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

  const emojiGrid = document.createElement("div");
  emojiGrid.className = "emoji-grid";
  for (const em of QUICK_EMOJIS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "emoji-btn";
    b.textContent = em;
    b.addEventListener("click", () => {
      if (activeEmojiTarget) void toggleReaction(activeEmojiTarget.targetPath, em);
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
      if (val && activeEmojiTarget) void toggleReaction(activeEmojiTarget.targetPath, val);
      emojiInput.value = "";
      closeEmojiPop();
    } else if (ev.key === "Escape") {
      closeEmojiPop();
    }
  });
  emojiPop.append(emojiGrid, emojiInput);

  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  const showToast = (msg: string) => {
    toastEl.textContent = msg;
    toastEl.classList.add("open");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("open"), 3600);
  };

  /* ----------------------------- Data Ingestion ----------------------------- */

  const threadReactionRe = new RegExp(`^${NS}/([^/]+)/reactions$`);
  const replyRe = new RegExp(`^${NS}/([^/]+)/replies$`);
  const replyReactionRe = new RegExp(`^${NS}/([^/]+)/replies/([^/]+)/reactions$`);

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
      const targetPath = `${NS}/${trm[1]!}`;
      setUserReaction(targetPath, rec.id, rec.data.emojis);
      return;
    }
    const rrm = replyReactionRe.exec(rec.collection);
    if (rrm) {
      const targetPath = `${NS}/${rrm[1]!}/replies/${rrm[2]!}`;
      setUserReaction(targetPath, rec.id, rec.data.emojis);
    }
  }

  function removeRecord(rec: RecordEnvelope): void {
    if (!rec || typeof rec.path !== "string") return;
    if (rec.collection === NS) {
      threadsById.delete(rec.id);
      repliesByThread.delete(rec.id);
      reactionsByTarget.delete(rec.path);
      if (activeThreadId === rec.id) activeThreadId = null;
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

  /* ----------------------------- Mention Autocomplete & Emoji Picker ----------------------------- */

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
    const inserted = `@${handle} `;
    textarea.value = textarea.value.slice(0, startIdx) + inserted + textarea.value.slice(endIdx);
    const pos = startIdx + inserted.length;
    textarea.focus();
    textarea.setSelectionRange(pos, pos);
    textarea.dispatchEvent(new Event("input"));
    closeMentionMenu();
  };

  const renderMentionMenu = () => {
    if (!mentionState || mentionState.options.length === 0) {
      closeMentionMenu();
      return;
    }
    const rect = mentionState.textarea.getBoundingClientRect();
    mentionMenu.style.top = `${Math.min(window.innerHeight - 160, rect.bottom + 4)}px`;
    mentionMenu.style.left = `${Math.max(8, Math.min(window.innerWidth - 224, rect.left))}px`;
    mentionMenu.replaceChildren();
    mentionState.options.forEach((opt, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `mention-opt${idx === mentionState!.selectedIdx ? " selected" : ""}`;
      const l = document.createElement("span");
      l.textContent = `@${opt.handle}`;
      const r = document.createElement("span");
      r.className = "mention-meta";
      r.append(document.createTextNode(opt.name));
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

  const openEmojiPop = (targetPath: string, anchorEl: HTMLElement) => {
    const rect = anchorEl.getBoundingClientRect();
    activeEmojiTarget = { targetPath };
    emojiPop.style.top = `${Math.min(window.innerHeight - 130, rect.bottom + 6)}px`;
    emojiPop.style.left = `${Math.max(8, Math.min(window.innerWidth - 246, rect.left - 140))}px`;
    emojiPop.classList.add("open");
    emojiInput.value = "";
    setTimeout(() => emojiInput.focus(), 10);
  };

  const closeEmojiPop = () => {
    activeEmojiTarget = null;
    emojiPop.classList.remove("open");
  };

  document.addEventListener("click", (ev) => {
    if (activeEmojiTarget && !emojiPop.contains(ev.target as Node)) closeEmojiPop();
  });

  /* ----------------------------- Mutations via Cap'n Web `ext.database()` ----------------------------- */

  async function createThread(anchor: PageAnchor, body: string): Promise<RecordEnvelope> {
    const created = await db.create(NS, {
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

  async function submitReply(threadId: string, textarea: HTMLTextAreaElement, btn: HTMLButtonElement) {
    const body = textarea.value.trim();
    if (!body) return;
    btn.disabled = true;
    try {
      const created = await db.create(`${NS}/${threadId}/replies`, {
        body,
        mentions: extractMentions(body),
        author: { $actor: "caller" },
      });
      ingestRecord(created);
      textarea.value = "";
      textarea.style.height = "";
      renderAll();
    } catch (err) {
      showToast(formatError(err));
    } finally {
      btn.disabled = false;
    }
  }

  async function toggleResolve(thread: RecordEnvelope) {
    const nextStatus = (thread.data.status || "open") === "resolved" ? "open" : "resolved";
    try {
      const updated = await db.update(thread.path, {
        status: nextStatus,
        resolvedBy: nextStatus === "resolved" ? { $actor: "caller" } : null,
        resolvedAt: nextStatus === "resolved" ? { $ts: "server" } : null,
      });
      ingestRecord(updated);
      renderAll();
    } catch (err) {
      showToast(formatError(err));
    }
  }

  async function toggleReaction(targetPath: string, emoji: string) {
    const uid = info.viewer?.uid;
    if (!uid) {
      showToast("Sign in to react to comments.");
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
        await db.delete(reactionDocPath).catch(() => {});
        reactionsByTarget.get(targetPath)?.delete(uid);
      } else {
        const existing = reactionsByTarget.get(targetPath)?.has(uid);
        if (existing) {
          const updated = await db.update(reactionDocPath, { emojis: currentList });
          ingestRecord(updated);
        } else {
          try {
            const created = await db.create(reactionCol, { emojis: currentList }, { id: uid });
            ingestRecord(created);
          } catch {
            const updated = await db.update(reactionDocPath, { emojis: currentList });
            ingestRecord(updated);
          }
        }
      }
      renderAll();
    } catch (err) {
      showToast(formatError(err));
    }
  }

  async function saveEdit(path: string, body: string) {
    const trimmed = body.trim();
    if (!trimmed) return;
    try {
      const updated = await db.update(path, { body: trimmed, mentions: extractMentions(trimmed) });
      ingestRecord(updated);
      editingTarget = null;
      renderAll();
    } catch (err) {
      showToast(formatError(err));
    }
  }

  async function deleteItem(rec: RecordEnvelope) {
    try {
      await db.delete(rec.path);
      removeRecord(rec);
      renderAll();
    } catch (err) {
      showToast(formatError(err));
    }
  }

  /* ----------------------------- Page Bridge Sync & Rendering ----------------------------- */

  async function syncPageOverlays(): Promise<void> {
    const openOnRoute = [...threadsById.values()]
      .filter((t) => (t.data.status || "open") === "open" && (t.data.route || "/") === activeRoute)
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

    await Promise.all([
      page.setHighlights(highlights, {
        draft: draftAnchor?.type === "text" ? (draftAnchor as PageTextAnchor) : null,
      }),
      page.setMarkers(markers, {
        draft: draftAnchor?.type === "point" ? (draftAnchor as PagePointAnchor) : null,
      }),
    ]).catch(() => {});
  }

  async function openComposerPopover(anchor: PageAnchor, x: number, y: number) {
    draftAnchor = anchor;
    void syncPageOverlays();
    const res = (await ui.openPopover({
      x,
      y,
      width: 328,
      height: 192,
      state: { anchor, route: activeRoute, mentions: getMentionCandidates() },
    })) as { body?: string } | null;
    draftAnchor = null;
    if (res?.body && res.body.trim()) {
      try {
        const created = await createThread(anchor, res.body.trim());
        activeTab = "open";
        activeThreadId = created.id;
        await ui.openSidebar();
        renderAll();
        const card = drawerList.querySelector(`[data-thread-id="${CSS.escape(created.id)}"]`);
        card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      } catch (err) {
        showToast(formatError(err));
      }
    }
    void syncPageOverlays();
  }

  function openThread(threadId: string) {
    const t = threadsById.get(threadId);
    if (t) activeTab = (t.data.status || "open") === "resolved" ? "resolved" : "open";
    activeThreadId = threadId;
    void ui.openSidebar();
    renderAll();
    const card = drawerList.querySelector(`[data-thread-id="${CSS.escape(threadId)}"]`);
    card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  const canEditOrDelete = (rec: RecordEnvelope): boolean => {
    if (info.viewer?.isOwner) return true;
    return Boolean(info.viewer?.uid && rec.ownerId && info.viewer.uid === rec.ownerId);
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

  const renderReactionsBar = (targetPath: string): HTMLElement | null => {
    const entries = aggregatedReactionsFor(targetPath);
    if (entries.length === 0) return null;
    const bar = document.createElement("div");
    bar.className = "reactions";
    const uid = info.viewer?.uid;
    for (const { emoji, users } of entries) {
      const pill = document.createElement("button");
      pill.type = "button";
      const mine = Boolean(uid && users.includes(uid));
      pill.className = `react-pill${mine ? " mine" : ""}`;
      pill.textContent = `${emoji} ${users.length}`;
      pill.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void toggleReaction(targetPath, emoji);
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
      openEmojiPop(targetPath, addBtn);
    });
    bar.append(addBtn);
    return bar;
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

    const reactBtn = document.createElement("button");
    reactBtn.type = "button";
    reactBtn.className = "tool-btn";
    reactBtn.title = "Add reaction";
    reactBtn.append(svgIcon(ICONS.smilePlus, 13));
    reactBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openEmojiPop(rec.path, reactBtn);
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
      editWrap.className = "edit-wrap";
      const editTa = document.createElement("textarea");
      editTa.className = "ta";
      editTa.value = editingTarget.body;
      attachMentionAutocomplete(editTa);
      const row = document.createElement("div");
      row.className = "row-end";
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

    const reactionsBar = renderReactionsBar(rec.path);
    if (reactionsBar) wrap.append(reactionsBar);
    return wrap;
  };

  function renderDrawer() {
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

    const viewerName = info.viewer?.name || info.viewer?.uid || "You";

    for (const thread of visible) {
      const card = document.createElement("div");
      card.className = `card${thread.id === activeThreadId ? " active" : ""}`;
      card.setAttribute("data-thread-id", thread.id);
      card.addEventListener("mouseenter", () => {
        hoveredThreadId = thread.id;
        void syncPageOverlays();
      });
      card.addEventListener("mouseleave", () => {
        if (hoveredThreadId === thread.id) hoveredThreadId = null;
        void syncPageOverlays();
      });

      const anchor = (thread.data.anchor as PageAnchor | undefined) ?? { type: "page" };
      card.addEventListener("click", (ev) => {
        const target = ev.target instanceof Element ? ev.target : null;
        if (target?.closest("button, textarea, input, a, .reply-wrap, .msg-tools")) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && sel.toString().trim()) return;
        activeThreadId = thread.id;
        const threadRoute = String(thread.data.route || "/");
        if (threadRoute !== activeRoute) {
          void page.navigate(threadRoute);
        }
        void page.scrollTo(anchor, { pulse: true, itemId: thread.id });
        renderDrawer();
        void syncPageOverlays();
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
      if (detachedIds.has(thread.id)) {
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
      selfAv.style.background = colorForId(info.viewer?.uid || "self");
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
  }

  function renderAll() {
    let openOnRoute = 0;
    for (const t of threadsById.values()) {
      if ((t.data.status || "open") === "open" && (t.data.route || "/") === activeRoute) openOnRoute++;
    }
    void ui.setBadge(openOnRoute);
    renderDrawer();
    void syncPageOverlays();
  }

  /* ----------------------------- Wire Events & Cap'n Web Subscriptions ----------------------------- */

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
    void openComposerPopover({ type: "page" }, 40, 24);
  });

  // Hydrate immediately from the shell's scoped IndexedDB cache for 0ms paint on reload
  const cache = ext.cache();
  const CACHE_KEY = "snapshot:v1";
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
      void cache
        .set(CACHE_KEY, JSON.stringify({ seq: lastSeq ?? 0, records }))
        .catch(() => {});
    }, 120);
  };

  try {
    const raw = await cache.get(CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { seq?: number; records?: RecordEnvelope[] };
      if (Array.isArray(parsed.records)) {
        for (const rec of parsed.records) ingestRecord(rec);
        if (typeof parsed.seq === "number" && parsed.seq > 0) lastSeq = parsed.seq;
        renderAll();
      }
    }
  } catch {
    // Cache miss or corrupt JSON — fall back cleanly to live snapshot
  }

  await Promise.all([
    page.setSelectionActions([{ id: "comment", label: "Comment", icon: "comment" }], (ev) => {
      void openComposerPopover(ev.anchor, ev.x, ev.y);
    }),
    page.setVisualActions(
      [{ id: "pin", label: "Pin", icon: "pin", placingHint: "Click to place pin" }],
      (ev) => {
        void openComposerPopover(ev.anchor, ev.x, ev.y);
      },
    ),
    page.setHighlights([], {
      onClick: (id) => openThread(id),
      onDetached: (ids) => {
        detachedIds.clear();
        for (const id of ids) detachedIds.add(id);
        renderDrawer();
      },
    }),
    page.setMarkers([], {
      onClick: (id) => openThread(id),
      onHover: (id) => {
        hoveredThreadId = id;
        void syncPageOverlays();
      },
      onDetached: (ids) => {
        for (const id of ids) detachedIds.add(id);
        renderDrawer();
      },
    }),
    page.onRouteChange((route) => {
      activeRoute = route;
      renderAll();
    }),
    ext.onPresenceChange((viewers) => {
      presenceViewers = viewers;
    }),
    ext.subscribe(
      {
        op: "subscribe",
        subId: "ext-comments",
        collection: NS,
        collectionGroup: false,
        recursive: true,
        limit: 100,
        includeInitial: true,
      },
      (frameMsg: LiveQueryServerFrame) => {
        if (frameMsg.op === "snapshot") {
          threadsById.clear();
          repliesByThread.clear();
          reactionsByTarget.clear();
          for (const rec of frameMsg.records) ingestRecord(rec);
          if (typeof frameMsg.seq === "number") lastSeq = frameMsg.seq;
          renderAll();
          scheduleCachePersist();
        } else if (frameMsg.op === "event") {
          if (frameMsg.event === "delete" || frameMsg.event === "leave") {
            removeRecord(frameMsg.record);
          } else {
            ingestRecord(frameMsg.record);
          }
          if (typeof frameMsg.seq === "number") lastSeq = frameMsg.seq;
          renderAll();
          scheduleCachePersist();
        }
      },
    ),
  ]);

  // Refresh actor list periodically when sidebar opens
  void ui.onSidebarToggle((open) => {
    if (open) {
      void db.actors().then((a) => {
        dbAgents = a;
      }).catch(() => {});
    }
  });

  renderAll();
}

void main();
