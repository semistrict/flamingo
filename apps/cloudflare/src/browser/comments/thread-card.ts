import type { SiteAnchor, RecordEnvelope } from "@flamingo/protocol";
import { colorForId, initialsFor, relativeTime, type CommentAuthorData } from "./format.ts";
import { ICONS, svgIcon } from "./styles.ts";

export interface EditingTarget {
  path: string;
  body: string;
}

export interface ThreadCardDeps {
  getViewer(): { uid: string; name: string | null; isOwner: boolean };
  getReplies(threadId: string): RecordEnvelope[];
  getAggregatedReactions(targetPath: string): Array<{ emoji: string; users: string[] }>;
  isDetached(threadId: string): boolean;
  isKnownAgentHandle(handle: string): boolean;
  getEditingTarget(): EditingTarget | null;
  setEditingTarget(target: EditingTarget | null): void;
  attachMentionAutocomplete(textarea: HTMLTextAreaElement): void;
  isMentionMenuOpen(): boolean;
  openEmojiPop(targetPath: string, anchorEl: HTMLElement): void;
  onSelectThread(thread: RecordEnvelope): void;
  onHoverThread(threadId: string | null): void;
  onSubmitReply(threadId: string, body: string): Promise<void>;
  onToggleResolve(thread: RecordEnvelope): Promise<void>;
  onToggleReaction(targetPath: string, emoji: string): Promise<void>;
  onSaveEdit(path: string, body: string): Promise<void>;
  onDeleteItem(rec: RecordEnvelope): Promise<void>;
  onRequestRender(): void;
}

function canEditOrDelete(deps: ThreadCardDeps, rec: RecordEnvelope): boolean {
  const viewer = deps.getViewer();
  if (viewer.isOwner) return true;
  return Boolean(viewer.uid && rec.ownerId && viewer.uid === rec.ownerId);
}

function renderFormattedBody(deps: ThreadCardDeps, container: HTMLElement, text: string): void {
  container.replaceChildren();
  const re = /(@[a-zA-Z0-9][a-zA-Z0-9_.-]{0,47})/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) container.append(document.createTextNode(text.slice(last, m.index)));
    const span = document.createElement("span");
    const token = m[1]!;
    span.className = `mention${deps.isKnownAgentHandle(token.slice(1)) ? " agent" : ""}`;
    span.textContent = token;
    container.append(span);
    last = m.index + token.length;
  }
  if (last < text.length) container.append(document.createTextNode(text.slice(last)));
}

function renderReactionsBar(deps: ThreadCardDeps, targetPath: string): HTMLElement | null {
  const entries = deps.getAggregatedReactions(targetPath);
  if (entries.length === 0) return null;
  const bar = document.createElement("div");
  bar.className = "reactions";
  const uid = deps.getViewer().uid;
  for (const { emoji, users } of entries) {
    const pill = document.createElement("button");
    pill.type = "button";
    const mine = Boolean(uid && users.includes(uid));
    pill.className = `react-pill${mine ? " mine" : ""}`;
    pill.textContent = `${emoji} ${users.length}`;
    pill.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void deps.onToggleReaction(targetPath, emoji);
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
    deps.openEmojiPop(targetPath, addBtn);
  });
  bar.append(addBtn);
  return bar;
}

function renderMessageBlock(deps: ThreadCardDeps, rec: RecordEnvelope, isRoot: boolean): HTMLElement {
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
    deps.openEmojiPop(rec.path, reactBtn);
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
      void deps.onToggleResolve(rec);
    });
    tools.append(resBtn);
  }
  if (canEditOrDelete(deps, rec)) {
    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "tool-btn";
    editBtn.title = "Edit";
    editBtn.append(svgIcon(ICONS.edit, 13));
    editBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      deps.setEditingTarget({ path: rec.path, body: String(rec.data.body || "") });
      deps.onRequestRender();
    });
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "tool-btn danger";
    delBtn.title = "Delete";
    delBtn.append(svgIcon(ICONS.trash, 13));
    delBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void deps.onDeleteItem(rec);
    });
    tools.append(editBtn, delBtn);
  }
  head.append(left, tools);
  wrap.append(head);

  const editingTarget = deps.getEditingTarget();
  if (editingTarget && editingTarget.path === rec.path) {
    const editWrap = document.createElement("div");
    editWrap.className = "edit-wrap";
    const editTa = document.createElement("textarea");
    editTa.className = "ta";
    editTa.value = editingTarget.body;
    deps.attachMentionAutocomplete(editTa);
    const row = document.createElement("div");
    row.className = "row-end";
    const cancelB = document.createElement("button");
    cancelB.type = "button";
    cancelB.className = "btn-secondary";
    cancelB.textContent = "Cancel";
    cancelB.addEventListener("click", () => {
      deps.setEditingTarget(null);
      deps.onRequestRender();
    });
    const saveB = document.createElement("button");
    saveB.type = "button";
    saveB.className = "btn-primary";
    saveB.textContent = "Save";
    saveB.addEventListener("click", () => {
      const trimmed = editTa.value.trim();
      if (!trimmed) return;
      deps.setEditingTarget(null);
      void deps.onSaveEdit(rec.path, trimmed);
    });
    row.append(cancelB, saveB);
    editWrap.append(editTa, row);
    wrap.append(editWrap);
  } else {
    const bodyEl = document.createElement("div");
    bodyEl.className = "msg-body";
    renderFormattedBody(deps, bodyEl, String(rec.data.body || ""));
    wrap.append(bodyEl);
  }

  const reactionsBar = renderReactionsBar(deps, rec.path);
  if (reactionsBar) wrap.append(reactionsBar);
  return wrap;
}

export function renderThreadCard(
  deps: ThreadCardDeps,
  thread: RecordEnvelope,
  isActive: boolean,
  viewerName: string,
  onActivate: (threadId: string) => void,
): HTMLDivElement {
  const viewer = deps.getViewer();
  const card = document.createElement("div");
  card.className = `card${isActive ? " active" : ""}`;
  card.setAttribute("data-thread-id", thread.id);
  card.addEventListener("mouseenter", () => deps.onHoverThread(thread.id));
  card.addEventListener("mouseleave", () => deps.onHoverThread(null));

  const anchor = (thread.data.anchor as SiteAnchor | undefined) ?? { type: "page" };
  card.addEventListener("click", (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    if (target?.closest("button, textarea, input, a, .reply-wrap, .msg-tools")) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) return;
    onActivate(thread.id);
    deps.onSelectThread(thread);
    deps.onRequestRender();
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
  if (deps.isDetached(thread.id)) {
    const det = document.createElement("span");
    det.className = "detached-tag";
    det.textContent = anchor.type === "point" ? "Moved" : "Edited";
    anchorEl.append(det);
  }
  card.append(anchorEl);
  card.append(renderMessageBlock(deps, thread, true));

  const replies = deps.getReplies(thread.id);
  if (replies.length > 0) {
    const repliesEl = document.createElement("div");
    repliesEl.className = "replies";
    for (const reply of replies) repliesEl.append(renderMessageBlock(deps, reply, false));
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
  deps.attachMentionAutocomplete(replyTa);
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
      await deps.onSubmitReply(thread.id, body);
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
    if (ev.key === "Enter" && !ev.shiftKey && !deps.isMentionMenuOpen()) {
      ev.preventDefault();
      void sendReply();
    }
  });
  replyBox.append(replyTa, replyBtn);
  replyWrap.append(selfAv, replyBox);
  card.append(replyWrap);
  return card;
}
