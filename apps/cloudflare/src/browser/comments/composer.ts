import type { SiteAnchor } from "@flamingo/protocol";
import { COMMENTS_SIDEBAR_WIDTH_PX, ICONS, svgIcon } from "./styles.ts";

export interface MentionCandidate {
  handle: string;
  name: string;
  isAgent: boolean;
}

export interface OpenComposerOptions {
  hostShadow: ShadowRoot;
  getFrame: () => HTMLIFrameElement;
  sidebarOpen: boolean;
  anchor: SiteAnchor;
  route: string;
  x: number;
  y: number;
  mentions: MentionCandidate[];
}

export interface ActiveComposerHandle {
  close(): void;
}

const POPOVER_WIDTH = 328;
const POPOVER_HEIGHT = 192;

/**
 * Open a floating comment composer popover directly inside the Shell's Shadow DOM.
 * Resolves with `{ body }` when submitted, or `null` if cancelled/dismissed.
 */
export function openCommentsComposer(
  opts: OpenComposerOptions,
  onHandle?: (handle: ActiveComposerHandle) => void,
): Promise<{ body: string } | null> {
  const { hostShadow, getFrame, sidebarOpen, anchor, route, x, y, mentions } = opts;

  const frameRect = getFrame().getBoundingClientRect();
  const absX = frameRect.left + x;
  const absY = frameRect.top + y;
  const reservedRight = sidebarOpen && window.innerWidth >= 820 ? COMMENTS_SIDEBAR_WIDTH_PX : 0;
  const maxRight = window.innerWidth - reservedRight;
  const left = Math.max(12, Math.min(maxRight - POPOVER_WIDTH - 12, absX));
  const top = Math.max(52, Math.min(window.innerHeight - POPOVER_HEIGHT - 16, absY));

  const backdrop = document.createElement("div");
  backdrop.className = "popover-backdrop";

  const shell = document.createElement("div");
  shell.className = "popover-shell";
  shell.style.left = `${left}px`;
  shell.style.top = `${top}px`;

  const root = document.createElement("div");
  root.className = "composer";

  const quote = document.createElement("div");
  quote.className = `composer-quote ${anchor.type}`;
  if (anchor.type === "text") {
    quote.textContent = `“${anchor.exact || ""}”`;
  } else if (anchor.type === "point") {
    quote.append(svgIcon(ICONS.pin, 12), document.createTextNode(anchor.label || "Pinned visual"));
  } else {
    quote.append(svgIcon(ICONS.page, 12), document.createTextNode(`Page: ${route}`));
  }

  const ta = document.createElement("textarea");
  ta.className = "composer-ta";
  ta.placeholder = "Add a comment… type @ to mention";

  const mentionMenu = document.createElement("div");
  mentionMenu.className = "composer-mention-menu";

  let mentionState: { startIdx: number; endIdx: number; options: MentionCandidate[]; selectedIdx: number } | null =
    null;

  const closeMentions = () => {
    mentionState = null;
    mentionMenu.classList.remove("open");
    mentionMenu.replaceChildren();
  };

  const applyMention = (handle: string) => {
    if (!mentionState) return;
    const inserted = `@${handle} `;
    ta.value = ta.value.slice(0, mentionState.startIdx) + inserted + ta.value.slice(mentionState.endIdx);
    const pos = mentionState.startIdx + inserted.length;
    ta.focus();
    ta.setSelectionRange(pos, pos);
    closeMentions();
  };

  const renderMentions = () => {
    if (!mentionState || mentionState.options.length === 0) {
      closeMentions();
      return;
    }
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

  ta.addEventListener("input", () => {
    const pos = ta.selectionStart || 0;
    const before = ta.value.slice(0, pos);
    const match = /(?:^|[\s(])@([a-zA-Z0-9_-]{0,32})$/.exec(before);
    if (!match) {
      closeMentions();
      return;
    }
    const query = match[1]!.toLowerCase();
    const atIdx = pos - match[1]!.length - 1;
    const options = mentions.filter((c) => c.handle.includes(query) || c.name.toLowerCase().includes(query));
    if (options.length === 0) {
      closeMentions();
      return;
    }
    mentionState = { startIdx: atIdx, endIdx: pos, options: options.slice(0, 6), selectedIdx: 0 };
    renderMentions();
  });

  const row = document.createElement("div");
  row.className = "composer-row";
  const hint = document.createElement("span");
  hint.className = "composer-hint";
  hint.textContent = "Enter to post · Shift+Enter newline";
  const btns = document.createElement("div");
  btns.className = "composer-btns";
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn-secondary";
  cancelBtn.textContent = "Cancel";
  const postBtn = document.createElement("button");
  postBtn.type = "button";
  postBtn.className = "btn-primary";
  postBtn.textContent = "Post";
  btns.append(cancelBtn, postBtn);
  row.append(hint, btns);

  root.append(quote, ta, mentionMenu, row);
  shell.append(root);
  hostShadow.append(backdrop, shell);

  // Trigger fade-in transition cleanly
  void shell.offsetWidth;
  shell.classList.add("open");

  return new Promise<{ body: string } | null>((resolve) => {
    let closed = false;

    const finish = (value: { body: string } | null) => {
      if (closed) return;
      closed = true;
      window.removeEventListener("keydown", onWindowKeyDown);
      backdrop.remove();
      shell.remove();
      resolve(value);
    };

    const submit = () => {
      const body = ta.value.trim();
      if (!body) return;
      postBtn.disabled = true;
      finish({ body });
    };

    const onWindowKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") finish(null);
    };

    backdrop.addEventListener("click", () => finish(null));
    cancelBtn.addEventListener("click", () => finish(null));
    postBtn.addEventListener("click", submit);
    window.addEventListener("keydown", onWindowKeyDown);

    ta.addEventListener("keydown", (ev) => {
      if (mentionState) {
        if (ev.key === "ArrowDown") {
          ev.preventDefault();
          mentionState.selectedIdx = (mentionState.selectedIdx + 1) % mentionState.options.length;
          renderMentions();
          return;
        }
        if (ev.key === "ArrowUp") {
          ev.preventDefault();
          mentionState.selectedIdx =
            (mentionState.selectedIdx - 1 + mentionState.options.length) % mentionState.options.length;
          renderMentions();
          return;
        }
        if ((ev.key === "Enter" || ev.key === "Tab") && !ev.metaKey && !ev.ctrlKey) {
          ev.preventDefault();
          applyMention(mentionState.options[mentionState.selectedIdx]!.handle);
          return;
        }
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          closeMentions();
          return;
        }
      }
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        submit();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        finish(null);
      }
    });

    onHandle?.({ close: () => finish(null) });

    ta.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      if (!closed) ta.focus({ preventScroll: true });
    });
  });
}
