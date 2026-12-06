/**
 * Floating comment composer popover (`composer.html`) for the Flamingo Comments extension.
 * Runs in its own opaque-origin sandbox iframe and talks to the Shell popover host over Cap'n Web.
 */

import { connectExtensionPopover, type PageAnchor } from "@flamingo/extension-sdk";

interface MentionCandidate {
  handle: string;
  name: string;
  isAgent: boolean;
}

interface ComposerState {
  anchor: PageAnchor;
  route: string;
  mentions: MentionCandidate[];
}

const SVG_NS = "http://www.w3.org/2000/svg";
function svgIcon(paths: string[], size = 12): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  return svg;
}

const ICON_PIN = [
  "M8 14.25s4.25-3.6 4.25-7.25a4.25 4.25 0 1 0-8.5 0c0 3.65 4.25 7.25 4.25 7.25Z",
  "M8 8.75a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5Z",
];
const ICON_PAGE = ["M4 2.5h5.25L12.5 5.75V13.5H4V2.5Z", "M9.25 2.5v3.25H12.5"];

async function main() {
  const host = connectExtensionPopover();
  const state = (await host.state()) as ComposerState | null;
  const anchor: PageAnchor = state?.anchor ?? { type: "page" };
  const route = state?.route ?? "/";
  const candidates: MentionCandidate[] = Array.isArray(state?.mentions) ? state.mentions : [];

  const root = document.getElementById("app")!;
  root.replaceChildren();

  const quote = document.createElement("div");
  quote.className = `quote ${anchor.type}`;
  if (anchor.type === "text") {
    quote.textContent = `“${anchor.exact || ""}”`;
  } else if (anchor.type === "point") {
    quote.append(svgIcon(ICON_PIN), document.createTextNode(anchor.label || "Pinned visual"));
  } else {
    quote.append(svgIcon(ICON_PAGE), document.createTextNode(`Page: ${route}`));
  }

  const ta = document.createElement("textarea");
  ta.className = "ta";
  ta.autofocus = true;
  ta.placeholder = "Add a comment… type @ to mention";

  const mentionMenu = document.createElement("div");
  mentionMenu.className = "mention-menu";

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
    const options = candidates.filter((c) => c.handle.includes(query) || c.name.toLowerCase().includes(query));
    if (options.length === 0) {
      closeMentions();
      return;
    }
    mentionState = { startIdx: atIdx, endIdx: pos, options: options.slice(0, 6), selectedIdx: 0 };
    renderMentions();
  });

  const submit = () => {
    const body = ta.value.trim();
    if (!body) return;
    postBtn.disabled = true;
    void host.submit({ body });
  };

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
        closeMentions();
        return;
      }
    }
    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      submit();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      void host.cancel();
    }
  });

  const row = document.createElement("div");
  row.className = "row";
  const hint = document.createElement("span");
  hint.className = "hint";
  hint.textContent = "Enter to post · Shift+Enter newline";
  const btns = document.createElement("div");
  btns.className = "btns";
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn-secondary";
  cancelBtn.textContent = "Cancel";
  cancelBtn.addEventListener("click", () => void host.cancel());
  const postBtn = document.createElement("button");
  postBtn.type = "button";
  postBtn.className = "btn-primary";
  postBtn.textContent = "Post";
  postBtn.addEventListener("click", submit);
  btns.append(cancelBtn, postBtn);
  row.append(hint, btns);

  root.append(quote, ta, mentionMenu, row);

  const focusInput = () => {
    window.focus();
    if (document.activeElement !== ta) {
      ta.focus({ preventScroll: true });
    }
  };
  focusInput();
  requestAnimationFrame(focusInput);
  setTimeout(focusInput, 30);
  window.addEventListener("focus", focusInput);
  window.addEventListener("message", (ev) => {
    if (ev.data && typeof ev.data === "object" && (ev.data as { type?: unknown }).type === "flamingo:ext-popover-focus") {
      focusInput();
    }
  });
}

void main();
