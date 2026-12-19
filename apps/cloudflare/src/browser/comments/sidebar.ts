import type { RecordEnvelope } from "@flamingo/protocol";
import type { MentionCandidate } from "./composer.ts";
import { colorForId, extractMentions, initialsFor, type CommentAuthorData } from "./format.ts";
import { createSidebarPopovers } from "./popovers.ts";
import { ICONS, svgIcon } from "./styles.ts";
import { renderThreadCard, type EditingTarget } from "./thread-card.ts";

export { colorForId, extractMentions, initialsFor, type CommentAuthorData };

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
  let editingTarget: EditingTarget | null = null;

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

  const popovers = createSidebarPopovers({
    getMentionCandidates: () => cb.getMentionCandidates(),
    onToggleReaction: (targetPath, emoji) => cb.onToggleReaction(targetPath, emoji),
  });

  const toastEl = document.createElement("div");
  toastEl.className = "toast";

  hostShadow.append(shellEl, popovers.mentionMenu, popovers.emojiPop, toastEl);

  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  const showToast = (msg: string) => {
    toastEl.textContent = msg;
    toastEl.classList.add("open");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("open"), 3600);
  };

  const cardDeps = {
    getViewer: () => cb.getViewer(),
    getReplies: (threadId: string) => cb.getReplies(threadId),
    getAggregatedReactions: (targetPath: string) => cb.getAggregatedReactions(targetPath),
    isDetached: (threadId: string) => cb.isDetached(threadId),
    isKnownAgentHandle: (handle: string) => cb.isKnownAgentHandle(handle),
    getEditingTarget: () => editingTarget,
    setEditingTarget: (target: EditingTarget | null) => {
      editingTarget = target;
    },
    attachMentionAutocomplete: popovers.attachMentionAutocomplete,
    isMentionMenuOpen: popovers.isMentionMenuOpen,
    openEmojiPop: popovers.openEmojiPop,
    onSelectThread: (thread: RecordEnvelope) => cb.onSelectThread(thread),
    onHoverThread: (threadId: string | null) => cb.onHoverThread(threadId),
    onSubmitReply: (threadId: string, body: string) => cb.onSubmitReply(threadId, body),
    onToggleResolve: (thread: RecordEnvelope) => cb.onToggleResolve(thread),
    onToggleReaction: (targetPath: string, emoji: string) => cb.onToggleReaction(targetPath, emoji),
    onSaveEdit: (path: string, body: string) => cb.onSaveEdit(path, body),
    onDeleteItem: (rec: RecordEnvelope) => cb.onDeleteItem(rec),
    onRequestRender: () => render(),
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
      const card = renderThreadCard(cardDeps, thread, thread.id === activeThreadId, viewerName, (threadId) => {
        activeThreadId = threadId;
      });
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
