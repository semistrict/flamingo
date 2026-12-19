import {
  slugifyMentionHandle,
  type PageAnchor,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { MentionCandidate } from "./composer.ts";
import { ICONS, svgIcon } from "./styles.ts";

const QUICK_EMOJIS = ["👍", "❤️", "🎉", "👀", "🔥", "😄", "🚀", "🤔"];
const AVATAR_PALETTE = [
  "var(--primary, #f472b6)",
  "var(--chart-2, #38bdf8)",
  "var(--chart-5, #34d399)",
  "var(--chart-3, #fbbf24)",
  "var(--chart-4, #a78bfa)",
  "var(--chart-6, #818cf8)",
];

export interface CommentAuthorData {
  id?: string;
  name?: string;
  handle?: string;
  type?: string;
  isOwner?: boolean;
  agentName?: string;
  agentHandle?: string;
}

export function colorForId(id: string): string {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return AVATAR_PALETTE[Math.abs(h) % AVATAR_PALETTE.length]!;
}

export function initialsFor(name: string): string {
  const clean = name.trim();
  if (!clean) return "?";
  const parts = clean.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

export function extractMentions(body: string): string[] {
  const found = new Set<string>();
  const re = /(?:^|[\s(])@([a-zA-Z0-9][a-zA-Z0-9_.-]{0,47})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    found.add(slugifyMentionHandle(m[1]!));
  }
  return [...found];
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

export interface CommentsSidebarCallbacks {
  getViewer(): { uid: string; name: string | null; isOwner: boolean };
  getActiveRoute(): string;
  getThreads(): RecordEnvelope[];
  getReplies(threadId: string): RecordEnvelope[];
  getAggregatedReactions(targetPath: string): Array<{ emoji: string; users: string[] }>;
  isDetached(threadId: string): boolean;
  isKnownAgentHandle(handle: string): boolean;
  getMentionCandidates(): MentionCandidate[];
  onClose(): void;
  onOpenPageComment(): void;
  onSelectThread(thread: RecordEnvelope): void;
  onHoverThread(threadId: string | null): void;
  onSubmitReply(threadId: string, body: string): Promise<void>;
  onToggleResolve(thread: RecordEnvelope): Promise<void>;
  onToggleReaction(targetPath: string, emoji: string): Promise<void>;
  onSaveEdit(path: string, body: string): Promise<void>;
  onDeleteItem(rec: RecordEnvelope): Promise<void>;
}

export interface CommentsSidebarView {
  readonly shellEl: HTMLDivElement;
  setActiveThread(threadId: string | null, tab?: "open" | "resolved"): void;
  scrollToThreadCard(threadId: string): void;
  render(): void;
  showToast(message: string): void;
}

export function createCommentsSidebarView(
  hostShadow: ShadowRoot,
  cb: CommentsSidebarCallbacks,
): CommentsSidebarView {
  let activeTab: "open" | "resolved" = "open";
  let scopeFilter: "page" | "all" = "page";
  let activeThreadId: string | null = null;
  let editingTarget: { path: string; body: string } | null = null;
  let activeEmojiTarget: { targetPath: string } | null = null;

  const shellEl = document.createElement("div");
  shellEl.className = "sidebar-shell";

  const drawerHeader = document.createElement("div");
  drawerHeader.className = "drawer-header";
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
  pageCommentBtn.addEventListener("click", () => cb.onOpenPageComment());

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "ghost-btn icon-only";
  closeBtn.title = "Close comments";
  closeBtn.setAttribute("aria-label", "Close comments");
  closeBtn.append(svgIcon(ICONS.close, 14));
  closeBtn.addEventListener("click", () => cb.onClose());

  headerActions.append(pageCommentBtn, closeBtn);
  drawerHeader.append(titleEl, headerActions);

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

  shellEl.append(drawerHeader, drawerBar, drawerList);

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
      if (activeEmojiTarget) void cb.onToggleReaction(activeEmojiTarget.targetPath, em);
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
      if (val && activeEmojiTarget) void cb.onToggleReaction(activeEmojiTarget.targetPath, val);
      emojiInput.value = "";
      closeEmojiPop();
    } else if (ev.key === "Escape") {
      closeEmojiPop();
    }
  });
  emojiPop.append(emojiGrid, emojiInput);

  const toastEl = document.createElement("div");
  toastEl.className = "toast";

  hostShadow.append(shellEl, mentionMenu, emojiPop, toastEl);

  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  const showToast = (msg: string) => {
    toastEl.textContent = msg;
    toastEl.classList.add("open");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("open"), 3600);
  };

  /* ----------------------------- Mention Autocomplete & Emoji Picker ----------------------------- */

  let mentionState: {
    textarea: HTMLTextAreaElement;
    startIdx: number;
    endIdx: number;
    options: MentionCandidate[];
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
      const options = cb
        .getMentionCandidates()
        .filter((c) => c.handle.includes(query) || c.name.toLowerCase().includes(query));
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
    if (activeEmojiTarget && !ev.composedPath().includes(emojiPop)) closeEmojiPop();
  });

  /* ----------------------------- Rendering Helpers ----------------------------- */

  const canEditOrDelete = (rec: RecordEnvelope): boolean => {
    const viewer = cb.getViewer();
    if (viewer.isOwner) return true;
    return Boolean(viewer.uid && rec.ownerId && viewer.uid === rec.ownerId);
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
      span.className = `mention${cb.isKnownAgentHandle(token.slice(1)) ? " agent" : ""}`;
      span.textContent = token;
      container.append(span);
      last = m.index + token.length;
    }
    if (last < text.length) container.append(document.createTextNode(text.slice(last)));
  };

  const renderReactionsBar = (targetPath: string): HTMLElement | null => {
    const entries = cb.getAggregatedReactions(targetPath);
    if (entries.length === 0) return null;
    const bar = document.createElement("div");
    bar.className = "reactions";
    const uid = cb.getViewer().uid;
    for (const { emoji, users } of entries) {
      const pill = document.createElement("button");
      pill.type = "button";
      const mine = Boolean(uid && users.includes(uid));
      pill.className = `react-pill${mine ? " mine" : ""}`;
      pill.textContent = `${emoji} ${users.length}`;
      pill.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void cb.onToggleReaction(targetPath, emoji);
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
        void cb.onToggleResolve(rec);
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
        render();
      });
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "tool-btn danger";
      delBtn.title = "Delete";
      delBtn.append(svgIcon(ICONS.trash, 13));
      delBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void cb.onDeleteItem(rec);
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
        render();
      });
      const saveB = document.createElement("button");
      saveB.type = "button";
      saveB.className = "btn-primary";
      saveB.textContent = "Save";
      saveB.addEventListener("click", () => {
        const trimmed = editTa.value.trim();
        if (!trimmed) return;
        editingTarget = null;
        void cb.onSaveEdit(rec.path, trimmed);
      });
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

  function render() {
    const activeRoute = cb.getActiveRoute();
    const allThreads = cb.getThreads();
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

    const viewer = cb.getViewer();
    const viewerName = viewer.name || viewer.uid || "You";

    for (const thread of visible) {
      const card = document.createElement("div");
      card.className = `card${thread.id === activeThreadId ? " active" : ""}`;
      card.setAttribute("data-thread-id", thread.id);
      card.addEventListener("mouseenter", () => cb.onHoverThread(thread.id));
      card.addEventListener("mouseleave", () => cb.onHoverThread(null));

      const anchor = (thread.data.anchor as PageAnchor | undefined) ?? { type: "page" };
      card.addEventListener("click", (ev) => {
        const target = ev.target instanceof Element ? ev.target : null;
        if (target?.closest("button, textarea, input, a, .reply-wrap, .msg-tools")) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && sel.toString().trim()) return;
        activeThreadId = thread.id;
        cb.onSelectThread(thread);
        render();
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
      if (cb.isDetached(thread.id)) {
        const det = document.createElement("span");
        det.className = "detached-tag";
        det.textContent = anchor.type === "point" ? "Moved" : "Edited";
        anchorEl.append(det);
      }
      card.append(anchorEl);
      card.append(renderMessageBlock(thread, true));

      const replies = cb.getReplies(thread.id);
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
      selfAv.style.background = colorForId(viewer.uid || "self");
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

      const sendReply = async () => {
        const body = replyTa.value.trim();
        if (!body) return;
        replyBtn.disabled = true;
        try {
          await cb.onSubmitReply(thread.id, body);
          replyTa.value = "";
          replyTa.style.height = "";
        } finally {
          replyBtn.disabled = !replyTa.value.trim();
        }
      };

      replyTa.addEventListener("input", () => {
        replyTa.style.height = "auto";
        replyTa.style.height = `${Math.min(110, replyTa.scrollHeight)}px`;
        replyBtn.disabled = !replyTa.value.trim();
      });
      replyBtn.addEventListener("click", () => void sendReply());
      replyTa.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && !ev.shiftKey && !mentionState) {
          ev.preventDefault();
          void sendReply();
        }
      });
      replyBox.append(replyTa, replyBtn);
      replyWrap.append(selfAv, replyBox);
      card.append(replyWrap);
      drawerList.append(card);
    }
  }

  openTabBtn.addEventListener("click", () => {
    activeTab = "open";
    render();
  });
  resolvedTabBtn.addEventListener("click", () => {
    activeTab = "resolved";
    render();
  });
  scopeBtn.addEventListener("click", () => {
    scopeFilter = scopeFilter === "page" ? "all" : "page";
    render();
  });

  return {
    shellEl,
    setActiveThread(threadId, tab) {
      activeThreadId = threadId;
      if (tab) activeTab = tab;
    },
    scrollToThreadCard(threadId) {
      const card = drawerList.querySelector(`[data-thread-id="${CSS.escape(threadId)}"]`);
      card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    },
    render,
    showToast,
  };
}
