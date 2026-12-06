/**
 * `/__flamingo/comments-frame.js`: lightweight, zero-auth DOM overlay injected into sandboxed
 * `flamingo:pages` HTML when the database's `comments` add-on is enabled.
 *
 * Responsibilities inside the sandboxed iframe:
 *  - Notion-style text selection -> floating "Comment" pill + W3C TextQuoteSelector
 *  - Non-destructive highlights via CSS Custom Highlight API (`::highlight(flamingo-comment)`)
 *  - Figma-style pin mode (`C` or shell toggle) -> click any SVG/diagram/canvas/image/element
 *  - Floating circular pin markers repositioned on scroll/resize/DOM mutations
 *  - Talks exclusively to the trusted Flamingo shell over `postMessage` scoped to `sandboxBase`
 */

import {
  sandboxBaseOf,
  SITE_COMMENTS_DETACHED_MESSAGE,
  SITE_COMMENTS_HOVER_MESSAGE,
  SITE_COMMENTS_NEW_MESSAGE,
  SITE_COMMENTS_PIN_MODE_MESSAGE,
  SITE_COMMENTS_READY_MESSAGE,
  SITE_COMMENTS_SCROLL_MESSAGE,
  SITE_COMMENTS_SELECT_MESSAGE,
  SITE_COMMENTS_SYNC_MESSAGE,
} from "@flamingo/protocol";

interface TextAnchor {
  type: "text";
  exact: string;
  prefix: string;
  suffix: string;
  selector: string;
}

interface PointAnchor {
  type: "point";
  selector: string;
  xRatio: number;
  yRatio: number;
  tagName: string;
  label: string;
}

type FrameAnchor = TextAnchor | PointAnchor | { type: "page" };

interface SyncedThread {
  id: string;
  anchor: FrameAnchor;
  authorId: string;
  authorName: string;
  body: string;
  mentionsAgent: boolean;
}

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

function isOverlayNode(node: EventTarget | Node | null): boolean {
  let cur: Node | null = node instanceof Node ? node : null;
  while (cur) {
    if (cur instanceof Element && cur.tagName.toLowerCase() === "flamingo-comments-frame") return true;
    cur = cur.parentNode;
  }
  return false;
}

function isEditable(el: EventTarget | null): boolean {
  if (!(el instanceof Element)) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select" || tag === "option") return true;
  if ((el as HTMLElement).isContentEditable) return true;
  return Boolean(el.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']"));
}

function buildCssSelector(el: Element): string {
  if (el.id && /^[a-zA-Z_][a-zA-Z0-9_:-]*$/.test(el.id)) {
    return `#${CSS.escape(el.id)}`;
  }
  const testId = el.getAttribute("data-testid") || el.getAttribute("data-id");
  if (testId) {
    const attr = el.hasAttribute("data-testid") ? "data-testid" : "data-id";
    return `[${attr}="${CSS.escape(testId)}"]`;
  }
  const parts: string[] = [];
  let cur: Element | null = el;
  let depth = 0;
  while (cur && cur !== document.body && cur !== document.documentElement && depth < 6) {
    if (cur.id && /^[a-zA-Z_][a-zA-Z0-9_:-]*$/.test(cur.id)) {
      parts.unshift(`#${CSS.escape(cur.id)}`);
      break;
    }
    const tag = cur.tagName.toLowerCase();
    let idx = 1;
    let sib = cur.previousElementSibling;
    while (sib) {
      if (sib.tagName.toLowerCase() === tag) idx++;
      sib = sib.previousElementSibling;
    }
    parts.unshift(`${tag}:nth-of-type(${idx})`);
    cur = cur.parentElement;
    depth++;
  }
  return parts.join(" > ");
}

function describeElement(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const label = el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("alt");
  if (label && label.trim()) return label.trim().slice(0, 80);
  if (tag === "svg") {
    const titleEl = el.querySelector("title");
    if (titleEl?.textContent?.trim()) return `Diagram: ${titleEl.textContent.trim().slice(0, 70)}`;
    return "SVG diagram";
  }
  if (tag === "canvas") return "Canvas visual";
  if (tag === "img") return "Image";
  const text = (el.textContent || "").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 64) : `<${tag}>`;
}

interface TextEntry {
  node: Text;
  start: number;
  end: number;
}

function collectTextNodes(): TextEntry[] {
  const nodes: TextEntry[] = [];
  if (!document.body) return nodes;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
      const p = node.parentElement;
      if (!p || isOverlayNode(p)) return NodeFilter.FILTER_REJECT;
      const tag = p.tagName.toLowerCase();
      if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let offset = 0;
  let cur: Node | null;
  while ((cur = walker.nextNode())) {
    const len = cur.nodeValue!.length;
    nodes.push({ node: cur as Text, start: offset, end: offset + len });
    offset += len;
  }
  return nodes;
}

function buildTextQuote(range: Range): TextAnchor | null {
  const exact = range.toString();
  if (!exact.trim()) return null;
  const nodes = collectTextNodes();
  let fullText = "";
  let startGlobal = -1;
  let endGlobal = -1;
  for (const entry of nodes) {
    if (entry.node === range.startContainer) startGlobal = entry.start + range.startOffset;
    if (entry.node === range.endContainer) endGlobal = entry.start + range.endOffset;
    fullText += entry.node.nodeValue ?? "";
  }
  if (startGlobal < 0 || endGlobal <= startGlobal) {
    const idx = fullText.indexOf(exact);
    if (idx >= 0) {
      startGlobal = idx;
      endGlobal = idx + exact.length;
    }
  }
  const prefix = startGlobal > 0 ? fullText.slice(Math.max(0, startGlobal - 36), startGlobal) : "";
  const suffix = endGlobal >= 0 ? fullText.slice(endGlobal, endGlobal + 36) : "";
  const anchorEl =
    range.commonAncestorContainer instanceof Element
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;
  return {
    type: "text",
    exact: exact.slice(0, 600),
    prefix,
    suffix,
    selector: anchorEl ? buildCssSelector(anchorEl) : "",
  };
}

function rangeFromOffsets(nodes: TextEntry[], start: number, end: number): Range | null {
  let startNode: Text | null = null;
  let startOff = 0;
  let endNode: Text | null = null;
  let endOff = 0;
  for (const entry of nodes) {
    if (!startNode && start >= entry.start && start <= entry.end) {
      startNode = entry.node;
      startOff = start - entry.start;
    }
    if (end >= entry.start && end <= entry.end) {
      endNode = entry.node;
      endOff = end - entry.start;
      break;
    }
  }
  if (!startNode || !endNode) return null;
  try {
    const r = document.createRange();
    r.setStart(startNode, Math.max(0, Math.min(startOff, startNode.nodeValue!.length)));
    r.setEnd(endNode, Math.max(0, Math.min(endOff, endNode.nodeValue!.length)));
    return r;
  } catch {
    return null;
  }
}

function resolveTextRange(anchor: TextAnchor, nodes: TextEntry[], fullText: string): Range | null {
  const exact = anchor.exact;
  if (!exact) return null;
  const matches: number[] = [];
  let pos = 0;
  while (pos <= fullText.length) {
    const idx = fullText.indexOf(exact, pos);
    if (idx === -1) break;
    matches.push(idx);
    pos = idx + Math.max(1, exact.length);
    if (matches.length >= 25) break;
  }
  if (matches.length === 0) return null;
  let bestIdx = matches[0]!;
  if (matches.length > 1) {
    const wantPre = anchor.prefix || "";
    const wantSuf = anchor.suffix || "";
    let bestScore = -1;
    for (const idx of matches) {
      const pre = fullText.slice(Math.max(0, idx - wantPre.length), idx);
      const suf = fullText.slice(idx + exact.length, idx + exact.length + wantSuf.length);
      let score = 0;
      for (let i = 1; i <= Math.min(pre.length, wantPre.length); i++) {
        if (pre[pre.length - i] === wantPre[wantPre.length - i]) score += 2;
        else break;
      }
      for (let i = 0; i < Math.min(suf.length, wantSuf.length); i++) {
        if (suf[i] === wantSuf[i]) score += 2;
        else break;
      }
      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    }
  }
  return rangeFromOffsets(nodes, bestIdx, bestIdx + exact.length);
}

function resolvePoint(anchor: PointAnchor): { el: Element; x: number; y: number } | null {
  if (!anchor.selector) return null;
  let el: Element | null = null;
  try {
    el = document.querySelector(anchor.selector);
  } catch {
    return null;
  }
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  const xr = Math.max(0, Math.min(1, anchor.xRatio));
  const yr = Math.max(0, Math.min(1, anchor.yRatio));
  return { el, x: rect.left + rect.width * xr, y: rect.top + rect.height * yr };
}

(() => {
  if (window.top === window) return;
  const sandboxBase = sandboxBaseOf(location.pathname);
  if (!sandboxBase) return;
  const shellOrigin = new URL(location.href).origin;
  const post = (msg: Record<string, unknown>) => parent.postMessage({ ...msg, sandboxBase }, shellOrigin);

  const mount = () => {
    if (!document.body || document.querySelector("flamingo-comments-frame")) return;

    const highlightCss = document.createElement("style");
    highlightCss.setAttribute("data-flamingo-comments-highlight", "1");
    highlightCss.textContent = `
      ::highlight(flamingo-comment) { background-color: rgba(251, 191, 36, 0.30); color: inherit; }
      ::highlight(flamingo-comment-active) { background-color: rgba(244, 114, 182, 0.42); color: inherit; }
      ::highlight(flamingo-comment-draft) { background-color: rgba(56, 189, 248, 0.32); color: inherit; }
      html[data-flamingo-pin-mode="1"], html[data-flamingo-pin-mode="1"] * { cursor: crosshair !important; }
    `;
    (document.head || document.documentElement).appendChild(highlightCss);

    const host = document.createElement("flamingo-comments-frame");
    host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147482990;display:block;";
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif; }
      .layer { position: fixed; inset: 0; pointer-events: none; }
      .sel-pill {
        position: fixed; pointer-events: auto; display: none; align-items: center; gap: 6px;
        padding: 6px 12px; border-radius: 999px; background: #141626;
        border: 1px solid rgba(255,255,255,0.2); color: #f8fafc; font-size: 12px; font-weight: 600;
        cursor: pointer; box-shadow: 0 10px 28px rgba(0,0,0,0.42); transform: translate(-50%, -100%);
      }
      .sel-pill:hover { background: #1e2138; border-color: rgba(244,114,182,0.65); }
      .pin-banner {
        position: fixed; top: 12px; left: 50%; transform: translateX(-50%); pointer-events: auto;
        display: none; align-items: center; gap: 10px; padding: 7px 14px; border-radius: 999px;
        background: rgba(20,22,38,0.96); border: 1px solid rgba(244,114,182,0.55); color: #fdf2f8;
        font-size: 12px; font-weight: 500; box-shadow: 0 10px 28px rgba(0,0,0,0.4);
      }
      .pin-banner.visible { display: inline-flex; }
      .pin-cancel {
        all: unset; padding: 2px 8px; border-radius: 999px; background: rgba(255,255,255,0.12);
        cursor: pointer; font-size: 11px;
      }
      .pin-marker {
        position: fixed; pointer-events: auto; width: 28px; height: 28px; border-radius: 50% 50% 50% 4px;
        transform: translate(-4px, -24px); display: inline-flex; align-items: center; justify-content: center;
        font-size: 11px; font-weight: 700; color: #0b0c14; border: 2px solid #0f101a;
        box-shadow: 0 4px 14px rgba(0,0,0,0.42); cursor: pointer; user-select: none;
        transition: transform 120ms ease, box-shadow 120ms ease;
      }
      .pin-marker:hover, .pin-marker.active {
        transform: translate(-4px, -26px) scale(1.12);
        box-shadow: 0 0 0 3px rgba(244,114,182,0.45), 0 6px 18px rgba(0,0,0,0.5);
        z-index: 5;
      }
      .pin-marker.agent-tag::after {
        content: ""; position: absolute; top: -2px; right: -2px; width: 8px; height: 8px;
        border-radius: 999px; background: #f472b6; border: 1.5px solid #0f101a;
      }
    `;

    const pinsLayer = document.createElement("div");
    pinsLayer.className = "layer";
    const selPill = document.createElement("button");
    selPill.type = "button";
    selPill.className = "sel-pill";
    selPill.textContent = "💬 Comment";
    const pinBanner = document.createElement("div");
    pinBanner.className = "pin-banner";
    const bannerTxt = document.createElement("span");
    bannerTxt.textContent = "📍 Click any diagram, image, or element to drop a comment pin";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "pin-cancel";
    cancelBtn.textContent = "Esc";
    pinBanner.append(bannerTxt, cancelBtn);
    shadow.append(style, pinsLayer, selPill, pinBanner);
    document.body.appendChild(host);

    let threads: SyncedThread[] = [];
    let activeThreadId: string | null = null;
    let hoveredThreadId: string | null = null;
    let draftAnchor: FrameAnchor | null = null;
    let draftRange: Range | null = null;
    let pinMode = false;
    let pendingRange: Range | null = null;
    const threadRanges = new Map<string, Range>();
    let lastDetachedKey = "";

    const setPinMode = (next: boolean, notifyShell = true) => {
      pinMode = next;
      document.documentElement.toggleAttribute("data-flamingo-pin-mode", pinMode);
      pinBanner.classList.toggle("visible", pinMode);
      if (pinMode) selPill.style.display = "none";
      if (notifyShell) post({ type: SITE_COMMENTS_PIN_MODE_MESSAGE, enabled: pinMode });
    };

    cancelBtn.addEventListener("click", () => setPinMode(false));

    let raf: number | null = null;
    const scheduleRender = () => {
      if (raf !== null) return;
      raf = requestAnimationFrame(() => {
        raf = null;
        renderOverlays();
      });
    };

    const renderOverlays = () => {
      threadRanges.clear();
      const detached: string[] = [];

      const textThreads = threads.filter((t) => t.anchor.type === "text");
      const baseRanges: Range[] = [];
      const activeRanges: Range[] = [];
      if (textThreads.length > 0 || (draftAnchor && draftAnchor.type === "text" && !draftRange)) {
        const nodes = collectTextNodes();
        let fullText = "";
        for (const n of nodes) fullText += n.node.nodeValue ?? "";
        for (const t of textThreads) {
          const r = resolveTextRange(t.anchor as TextAnchor, nodes, fullText);
          if (r) {
            threadRanges.set(t.id, r);
            if (t.id === activeThreadId || t.id === hoveredThreadId) activeRanges.push(r);
            else baseRanges.push(r);
          } else {
            detached.push(t.id);
          }
        }
        if (draftAnchor && draftAnchor.type === "text" && !draftRange) {
          draftRange = resolveTextRange(draftAnchor, nodes, fullText);
        }
      }

      const cssHighlights = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
      const HighlightCtor = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
      if (cssHighlights && HighlightCtor) {
        if (baseRanges.length > 0) cssHighlights.set("flamingo-comment", new HighlightCtor(...baseRanges));
        else cssHighlights.delete("flamingo-comment");
        if (activeRanges.length > 0) cssHighlights.set("flamingo-comment-active", new HighlightCtor(...activeRanges));
        else cssHighlights.delete("flamingo-comment-active");
        if (draftRange) cssHighlights.set("flamingo-comment-draft", new HighlightCtor(draftRange));
        else cssHighlights.delete("flamingo-comment-draft");
      }

      pinsLayer.replaceChildren();
      const pointThreads = threads.filter((t) => t.anchor.type === "point");
      pointThreads.forEach((t, idx) => {
        const pos = resolvePoint(t.anchor as PointAnchor);
        if (!pos) {
          detached.push(t.id);
          return;
        }
        if (pos.x < -32 || pos.y < -32 || pos.x > window.innerWidth + 32 || pos.y > window.innerHeight + 32) return;
        const pin = document.createElement("button");
        pin.type = "button";
        const isActive = t.id === activeThreadId || t.id === hoveredThreadId;
        pin.className = `pin-marker${isActive ? " active" : ""}${t.mentionsAgent ? " agent-tag" : ""}`;
        pin.style.left = `${pos.x}px`;
        pin.style.top = `${pos.y}px`;
        pin.style.background = colorForId(t.authorId || String(idx));
        pin.textContent = initialsFor(t.authorName);
        pin.title = `${t.authorName}: ${t.body.slice(0, 120)}`;
        pin.addEventListener("click", (ev) => {
          ev.stopPropagation();
          post({ type: SITE_COMMENTS_SELECT_MESSAGE, threadId: t.id });
        });
        pin.addEventListener("mouseenter", () => post({ type: SITE_COMMENTS_HOVER_MESSAGE, threadId: t.id }));
        pin.addEventListener("mouseleave", () => post({ type: SITE_COMMENTS_HOVER_MESSAGE, threadId: null }));
        pinsLayer.append(pin);
      });

      if (draftAnchor && draftAnchor.type === "point") {
        const pos = resolvePoint(draftAnchor);
        if (pos) {
          const preview = document.createElement("div");
          preview.className = "pin-marker active";
          preview.style.left = `${pos.x}px`;
          preview.style.top = `${pos.y}px`;
          preview.style.background = "#38bdf8";
          preview.textContent = "+";
          pinsLayer.append(preview);
        }
      }

      const key = detached.sort().join(",");
      if (key !== lastDetachedKey) {
        lastDetachedKey = key;
        post({ type: SITE_COMMENTS_DETACHED_MESSAGE, threadIds: detached });
      }
    };

    const updateSelectionPill = () => {
      if (pinMode) {
        selPill.style.display = "none";
        return;
      }
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        pendingRange = null;
        selPill.style.display = "none";
        return;
      }
      if (!sel.toString().trim()) {
        pendingRange = null;
        selPill.style.display = "none";
        return;
      }
      const range = sel.getRangeAt(0);
      const anc =
        range.commonAncestorContainer instanceof Element
          ? range.commonAncestorContainer
          : range.commonAncestorContainer.parentElement;
      if (!anc || isOverlayNode(anc) || isEditable(anc)) {
        pendingRange = null;
        selPill.style.display = "none";
        return;
      }
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        selPill.style.display = "none";
        return;
      }
      pendingRange = range.cloneRange();
      selPill.style.left = `${Math.max(60, Math.min(window.innerWidth - 60, rect.left + rect.width / 2))}px`;
      selPill.style.top = `${Math.max(36, rect.top - 8)}px`;
      selPill.style.display = "inline-flex";
    };

    selPill.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    selPill.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (!pendingRange) return;
      const anchor = buildTextQuote(pendingRange);
      if (!anchor) return;
      const rect = pendingRange.getBoundingClientRect();
      draftAnchor = anchor;
      draftRange = pendingRange.cloneRange();
      window.getSelection()?.removeAllRanges();
      pendingRange = null;
      selPill.style.display = "none";
      scheduleRender();
      post({ type: SITE_COMMENTS_NEW_MESSAGE, anchor, x: rect.left, y: rect.bottom + 10 });
    });

    document.addEventListener("mouseup", () => setTimeout(updateSelectionPill, 15));
    document.addEventListener("keyup", () => setTimeout(updateSelectionPill, 15));

    document.addEventListener(
      "click",
      (ev) => {
        const path = ev.composedPath ? ev.composedPath() : [ev.target];
        if (path.some((n) => isOverlayNode(n))) return;

        if (pinMode) {
          ev.preventDefault();
          ev.stopPropagation();
          const targetEl = ev.target instanceof Element ? ev.target : document.body;
          const rect = targetEl.getBoundingClientRect();
          const xRatio = rect.width > 0 ? Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)) : 0.5;
          const yRatio = rect.height > 0 ? Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height)) : 0.5;
          const anchor: PointAnchor = {
            type: "point",
            selector: buildCssSelector(targetEl),
            xRatio: Number(xRatio.toFixed(4)),
            yRatio: Number(yRatio.toFixed(4)),
            tagName: targetEl.tagName.toLowerCase(),
            label: describeElement(targetEl),
          };
          setPinMode(false);
          draftAnchor = anchor;
          draftRange = null;
          scheduleRender();
          post({ type: SITE_COMMENTS_NEW_MESSAGE, anchor, x: ev.clientX + 16, y: ev.clientY + 12 });
          return;
        }

        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        for (const [threadId, range] of threadRanges.entries()) {
          const rects = range.getClientRects();
          for (let i = 0; i < rects.length; i++) {
            const r = rects[i]!;
            if (ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom) {
              post({ type: SITE_COMMENTS_SELECT_MESSAGE, threadId });
              return;
            }
          }
        }
      },
      true,
    );

    document.addEventListener("keydown", (ev) => {
      const path = ev.composedPath ? ev.composedPath() : [ev.target];
      const inEditable = path.some((n) => isEditable(n));
      if (ev.key === "Escape") {
        if (pinMode) setPinMode(false);
        return;
      }
      if (!inEditable && !ev.metaKey && !ev.ctrlKey && !ev.altKey && ev.key.toLowerCase() === "c") {
        setPinMode(!pinMode);
      }
    });

    window.addEventListener("scroll", scheduleRender, { passive: true });
    window.addEventListener("resize", scheduleRender, { passive: true });

    let mutTimer: ReturnType<typeof setTimeout> | null = null;
    new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (!isOverlayNode(m.target)) {
          if (mutTimer) clearTimeout(mutTimer);
          mutTimer = setTimeout(scheduleRender, 140);
          break;
        }
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });

    window.addEventListener("message", (event) => {
      if (event.source !== parent || event.origin !== shellOrigin) return;
      const msg = event.data as Record<string, unknown> | null;
      if (!msg || typeof msg.type !== "string") return;
      if (msg.type === SITE_COMMENTS_SYNC_MESSAGE) {
        threads = Array.isArray(msg.threads) ? (msg.threads as SyncedThread[]) : [];
        activeThreadId = typeof msg.activeThreadId === "string" ? msg.activeThreadId : null;
        hoveredThreadId = typeof msg.hoveredThreadId === "string" ? msg.hoveredThreadId : null;
        if (!msg.keepDraft) {
          draftAnchor = null;
          draftRange = null;
        }
        scheduleRender();
      } else if (msg.type === SITE_COMMENTS_PIN_MODE_MESSAGE) {
        setPinMode(Boolean(msg.enabled), false);
      } else if (msg.type === SITE_COMMENTS_SCROLL_MESSAGE && typeof msg.threadId === "string") {
        const r = threadRanges.get(msg.threadId);
        if (r) {
          const rect = r.getBoundingClientRect();
          if (rect.height > 0) {
            window.scrollTo({ top: Math.max(0, window.scrollY + rect.top - 120), behavior: "smooth" });
          }
        } else {
          const found = threads.find((t) => t.id === msg.threadId);
          if (found && found.anchor.type === "point") {
            const pos = resolvePoint(found.anchor);
            pos?.el.scrollIntoView({ behavior: "smooth", block: "center" });
          }
        }
      }
    });

    post({ type: SITE_COMMENTS_READY_MESSAGE });
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount, { once: true });
  } else {
    mount();
  }
})();
