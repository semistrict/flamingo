import type { MentionCandidate } from "./composer.ts";

const QUICK_EMOJIS = ["👍", "❤️", "🎉", "👀", "🔥", "😄", "🚀", "🤔"];

export interface SidebarPopovers {
  readonly mentionMenu: HTMLDivElement;
  readonly emojiPop: HTMLDivElement;
  attachMentionAutocomplete(textarea: HTMLTextAreaElement): void;
  isMentionMenuOpen(): boolean;
  openEmojiPop(targetPath: string, anchorEl: HTMLElement): void;
}

export function createSidebarPopovers(deps: {
  getMentionCandidates(): MentionCandidate[];
  onToggleReaction(targetPath: string, emoji: string): Promise<void>;
}): SidebarPopovers {
  let activeEmojiTarget: { targetPath: string } | null = null;
  let mentionState: {
    textarea: HTMLTextAreaElement;
    startIdx: number;
    endIdx: number;
    options: MentionCandidate[];
    selectedIdx: number;
  } | null = null;

  const mentionMenu = document.createElement("div");
  mentionMenu.className = "mention-menu";

  const emojiPop = document.createElement("div");
  emojiPop.className = "emoji-pop";
  const emojiGrid = document.createElement("div");
  emojiGrid.className = "emoji-grid";

  const closeEmojiPop = () => {
    activeEmojiTarget = null;
    emojiPop.classList.remove("open");
  };

  for (const em of QUICK_EMOJIS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "emoji-btn";
    b.textContent = em;
    b.addEventListener("click", () => {
      if (activeEmojiTarget) void deps.onToggleReaction(activeEmojiTarget.targetPath, em);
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
      if (val && activeEmojiTarget) void deps.onToggleReaction(activeEmojiTarget.targetPath, val);
      emojiInput.value = "";
      closeEmojiPop();
    } else if (ev.key === "Escape") {
      closeEmojiPop();
    }
  });
  emojiPop.append(emojiGrid, emojiInput);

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
      const options = deps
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

  document.addEventListener("click", (ev) => {
    if (activeEmojiTarget && !ev.composedPath().includes(emojiPop)) closeEmojiPop();
  });

  return {
    mentionMenu,
    emojiPop,
    attachMentionAutocomplete,
    isMentionMenuOpen: () => mentionState !== null,
    openEmojiPop,
  };
}
