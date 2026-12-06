/**
 * `/__flamingo/comments-frame.js`: lightweight, zero-auth DOM overlay injected into sandboxed
 * `flamingo:pages` HTML when the database's `comments` add-on is enabled.
 *
 * Responsibilities inside the sandboxed iframe:
 *  - Notion-style text selection -> floating "Comment" pill + W3C TextQuoteSelector
 *  - Non-destructive highlights via CSS Custom Highlight API (`::highlight(flamingo-comment)`)
 *  - Contextual bottom-right "Pin" button on hover over diagrams/visuals (SVG, canvas, images, figures)
 *  - Floating circular pin markers repositioned on scroll/resize/DOM mutations
 *  - Inherits the org's custom CSS variables (`--popover`, `--primary`, `--border`, `--radius`, `--font-sans`, etc.)
 *  - Talks exclusively to the trusted Flamingo shell over `postMessage` scoped to `sandboxBase`
 */

import {
  sandboxBaseOf,
  SITE_COMMENTS_DETACHED_MESSAGE,
  SITE_COMMENTS_HOVER_MESSAGE,
  SITE_COMMENTS_NEW_MESSAGE,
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

const PIN_PALETTE = [
  "var(--primary, #f472b6)",
  "var(--chart-2, #38bdf8)",
  "var(--chart-5, #34d399)",
  "var(--chart-3, #fbbf24)",
  "var(--chart-4, #a78bfa)",
  "var(--chart-6, #818cf8)",
];

const SVG_NS = "http://www.w3.org/2000/svg";

function svgIcon(paths: string[], size = 13): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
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

const ICON_COMMENT = [
  "M2.5 3.5A1.5 1.5 0 0 1 4 2h8a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 12 11H6.5L3.25 13.75A.5.5 0 0 1 2.5 13.36V3.5Z",
];
const ICON_PIN = [
  "M8 14.25s4.25-3.6 4.25-7.25a4.25 4.25 0 1 0-8.5 0c0 3.65 4.25 7.25 4.25 7.25Z",
  "M8 8.75a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5Z",
];

function colorForId(id: string): string {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return PIN_PALETTE[Math.abs(h) % PIN_PALETTE.length]!;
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

const DIAGRAM_SELECTOR = "svg, canvas, img, figure, [data-diagram], [data-visual], [role='img']";
const MIN_DIAGRAM_WIDTH = 96;
const MIN_DIAGRAM_HEIGHT = 64;

function isEligibleDiagram(el: Element): boolean {
  if (isOverlayNode(el)) return false;
  if (el.closest("button, a, nav, header")) return false;
  const rect = el.getBoundingClientRect();
  return rect.width >= MIN_DIAGRAM_WIDTH && rect.height >= MIN_DIAGRAM_HEIGHT;
}

function findDiagramElement(target: EventTarget | null): Element | null {
  if (!(target instanceof Element) || isOverlayNode(target)) return null;
  // Walk up from target to find the closest eligible visual/diagram element.
  // If inside an SVG sub-element (rect, path, g, text), `closest("svg")` snaps cleanly to the SVG itself.
  let cur: Element | null = target.closest(DIAGRAM_SELECTOR);
  while (cur) {
    const tag = cur.tagName.toLowerCase();
    // If we hit a <figure> that contains a primary visual (svg/canvas/img), prefer that inner visual if large enough,
    // otherwise keep the <figure> itself.
    if (tag === "figure") {
      const inner = cur.querySelector("svg, canvas, img");
      if (inner && isEligibleDiagram(inner)) return inner;
    }
    if (isEligibleDiagram(cur)) return cur;
    cur = cur.parentElement ? cur.parentElement.closest(DIAGRAM_SELECTOR) : null;
  }
  return null;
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
    const figCap = el.closest("figure")?.querySelector("figcaption")?.textContent?.trim();
    if (figCap) return figCap.slice(0, 72);
    return "Diagram";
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
      ::highlight(flamingo-comment) { background-color: color-mix(in oklch, var(--warning, #fbbf24) 26%, transparent); color: inherit; }
      ::highlight(flamingo-comment-active) { background-color: color-mix(in oklch, var(--primary, #f472b6) 34%, transparent); color: inherit; }
      ::highlight(flamingo-comment-draft) { background-color: color-mix(in oklch, var(--info, #38bdf8) 28%, transparent); color: inherit; }
      [data-flamingo-pin-target="1"], [data-flamingo-pin-target="1"] * { cursor: crosshair !important; }
    `;
    (document.head || document.documentElement).appendChild(highlightCss);

    const host = document.createElement("flamingo-comments-frame");
    host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147482990;display:block;";
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      :host {
        all: initial;
        font-family: var(--font-sans, "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
        color: var(--popover-foreground, #eceef7);
      }
      * { box-sizing: border-box; }
      .layer { position: fixed; inset: 0; pointer-events: none; }
      .sel-pill {
        position: fixed; pointer-events: auto; display: none; align-items: center; gap: 6px;
        padding: 5px 10px; border-radius: min(var(--radius, 0.625rem), 10px);
        background: var(--popover, oklch(0.195 0.02 264));
        border: 1px solid var(--border, oklch(0.29 0.024 264));
        color: var(--popover-foreground, oklch(0.955 0.008 264));
        font-family: inherit; font-size: 12px; font-weight: 500; letter-spacing: -0.005em;
        cursor: pointer; box-shadow: 0 8px 24px rgba(0,0,0,0.22), 0 1px 3px rgba(0,0,0,0.12);
        transform: translate(-50%, -100%);
        transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
      }
      .sel-pill:hover {
        background: var(--accent, oklch(0.26 0.026 264));
        color: var(--accent-foreground, var(--popover-foreground, #ffffff));
        border-color: color-mix(in oklch, var(--primary, #f472b6) 55%, var(--border, #444));
      }
      .diagram-outline {
        position: fixed; pointer-events: none; display: none;
        border-radius: var(--radius, 0.625rem);
        border: 1.5px dashed color-mix(in oklch, var(--primary, #f472b6) 75%, transparent);
        background: color-mix(in oklch, var(--primary, #f472b6) 5%, transparent);
        transition: opacity 120ms ease;
      }
      .diagram-outline.visible { display: block; }
      .diagram-pin-btn {
        position: fixed; pointer-events: auto; display: none; align-items: center; gap: 5px;
        padding: 5px 9px; border-radius: min(var(--radius, 0.625rem), 999px);
        background: color-mix(in oklch, var(--popover, oklch(0.195 0.02 264)) 94%, transparent);
        backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
        border: 1px solid var(--border, oklch(0.29 0.024 264));
        color: var(--popover-foreground, oklch(0.955 0.008 264));
        font-family: inherit; font-size: 11.5px; font-weight: 500; line-height: 1;
        cursor: pointer; user-select: none;
        box-shadow: 0 4px 14px rgba(0,0,0,0.18), 0 1px 2px rgba(0,0,0,0.1);
        transform: translate(-100%, -100%);
        transition: background 120ms ease, border-color 120ms ease, color 120ms ease, opacity 120ms ease;
      }
      .diagram-pin-btn.visible { display: inline-flex; }
      .diagram-pin-btn:hover {
        border-color: color-mix(in oklch, var(--primary, #f472b6) 65%, var(--border, #444));
        background: var(--accent, oklch(0.26 0.026 264));
        color: var(--accent-foreground, var(--popover-foreground, #ffffff));
      }
      .diagram-pin-btn.placing {
        background: var(--primary, oklch(0.69 0.21 355));
        border-color: var(--primary, oklch(0.69 0.21 355));
        color: var(--primary-foreground, #ffffff);
      }
      .diagram-pin-btn .kbd {
        font-size: 10px; opacity: 0.85; padding: 1px 4px; border-radius: 4px;
        background: color-mix(in oklch, currentColor 14%, transparent);
      }
      .pin-marker {
        position: fixed; pointer-events: auto; width: 26px; height: 26px; border-radius: 50% 50% 50% 4px;
        transform: translate(-4px, -22px); display: inline-flex; align-items: center; justify-content: center;
        font-family: inherit; font-size: 10.5px; font-weight: 700;
        color: var(--primary-foreground, #ffffff);
        border: 2px solid var(--background, oklch(0.145 0.014 264));
        box-shadow: 0 3px 10px rgba(0,0,0,0.28); cursor: pointer; user-select: none;
        transition: transform 120ms ease, box-shadow 120ms ease;
      }
      .pin-marker:hover, .pin-marker.active {
        transform: translate(-4px, -24px) scale(1.12);
        box-shadow: 0 0 0 3px color-mix(in oklch, var(--ring, var(--primary, #f472b6)) 40%, transparent), 0 5px 14px rgba(0,0,0,0.34);
        z-index: 5;
      }
      .pin-marker.agent-tag::after {
        content: ""; position: absolute; top: -2px; right: -2px; width: 8px; height: 8px;
        border-radius: 999px; background: var(--primary, #f472b6);
        border: 1.5px solid var(--background, oklch(0.145 0.014 264));
      }
      @keyframes flamingo-pulse {
        0% { transform: translate(-50%, -50%) scale(0.7); opacity: 0.95; }
        100% { transform: translate(-50%, -50%) scale(2.4); opacity: 0; }
      }
      .focus-pulse {
        position: fixed; pointer-events: none; width: 28px; height: 28px; border-radius: 999px;
        border: 2.5px solid var(--primary, #f472b6);
        background: color-mix(in oklch, var(--primary, #f472b6) 18%, transparent);
        animation: flamingo-pulse 680ms cubic-bezier(0.2, 0.8, 0.2, 1) forwards;
        z-index: 10;
      }
    `;

    const pinsLayer = document.createElement("div");
    pinsLayer.className = "layer";

    const diagramOutline = document.createElement("div");
    diagramOutline.className = "diagram-outline";

    const diagramPinBtn = document.createElement("button");
    diagramPinBtn.type = "button";
    diagramPinBtn.className = "diagram-pin-btn";

    const selPill = document.createElement("button");
    selPill.type = "button";
    selPill.className = "sel-pill";
    selPill.append(svgIcon(ICON_COMMENT, 13), document.createTextNode("Comment"));

    shadow.append(style, diagramOutline, pinsLayer, diagramPinBtn, selPill);
    document.body.appendChild(host);

    let threads: SyncedThread[] = [];
    let activeThreadId: string | null = null;
    let hoveredThreadId: string | null = null;
    let draftAnchor: FrameAnchor | null = null;
    let draftRange: Range | null = null;
    let hoveredDiagram: Element | null = null;
    let activePinDiagram: Element | null = null;
    let hoveringPinBtn = false;
    let hideHoverTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingRange: Range | null = null;
    const threadRanges = new Map<string, Range>();
    let lastDetachedKey = "";

    const renderDiagramControl = () => {
      const target = activePinDiagram ?? hoveredDiagram;
      if (!target || !target.isConnected) {
        diagramPinBtn.classList.remove("visible", "placing");
        diagramOutline.classList.remove("visible");
        return;
      }
      const rect = target.getBoundingClientRect();
      const offscreen =
        rect.width < MIN_DIAGRAM_WIDTH ||
        rect.height < MIN_DIAGRAM_HEIGHT ||
        rect.bottom < 20 ||
        rect.top > window.innerHeight - 20 ||
        rect.right < 20 ||
        rect.left > window.innerWidth - 20;
      if (offscreen) {
        diagramPinBtn.classList.remove("visible", "placing");
        diagramOutline.classList.remove("visible");
        return;
      }

      const insetRight = Math.min(window.innerWidth - 8, Math.max(88, rect.right - 10));
      const insetBottom = Math.min(window.innerHeight - 8, Math.max(40, rect.bottom - 10));
      diagramPinBtn.style.left = `${insetRight}px`;
      diagramPinBtn.style.top = `${insetBottom}px`;

      diagramPinBtn.replaceChildren();
      if (activePinDiagram) {
        diagramPinBtn.classList.add("visible", "placing");
        const kbd = document.createElement("span");
        kbd.className = "kbd";
        kbd.textContent = "Esc";
        diagramPinBtn.append(svgIcon(ICON_PIN, 12), document.createTextNode("Click to place pin"), kbd);
        diagramPinBtn.title = "Click anywhere on this visual to place a pin (or click here / Esc to cancel)";
        diagramOutline.style.left = `${rect.left}px`;
        diagramOutline.style.top = `${rect.top}px`;
        diagramOutline.style.width = `${rect.width}px`;
        diagramOutline.style.height = `${rect.height}px`;
        diagramOutline.classList.add("visible");
      } else {
        diagramPinBtn.classList.add("visible");
        diagramPinBtn.classList.remove("placing");
        diagramPinBtn.append(svgIcon(ICON_PIN, 12), document.createTextNode("Pin"));
        diagramPinBtn.title = "Pin a comment onto this diagram or visual";
        diagramOutline.classList.remove("visible");
      }
    };

    const setActivePinDiagram = (next: Element | null) => {
      if (activePinDiagram && activePinDiagram !== next) {
        activePinDiagram.removeAttribute("data-flamingo-pin-target");
      }
      activePinDiagram = next;
      if (activePinDiagram) {
        activePinDiagram.setAttribute("data-flamingo-pin-target", "1");
        selPill.style.display = "none";
      }
      renderDiagramControl();
    };

    diagramPinBtn.addEventListener("mouseenter", () => {
      hoveringPinBtn = true;
      if (hideHoverTimer) {
        clearTimeout(hideHoverTimer);
        hideHoverTimer = null;
      }
    });
    diagramPinBtn.addEventListener("mouseleave", () => {
      hoveringPinBtn = false;
      if (!activePinDiagram) {
        hideHoverTimer = setTimeout(() => {
          if (!hoveringPinBtn && !activePinDiagram) {
            hoveredDiagram = null;
            renderDiagramControl();
          }
        }, 120);
      }
    });
    diagramPinBtn.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    diagramPinBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (activePinDiagram) {
        setActivePinDiagram(null);
      } else if (hoveredDiagram) {
        setActivePinDiagram(hoveredDiagram);
      }
    });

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
          preview.style.background = "var(--primary, #f472b6)";
          preview.textContent = "+";
          pinsLayer.append(preview);
        }
      }

      renderDiagramControl();

      const key = detached.sort().join(",");
      if (key !== lastDetachedKey) {
        lastDetachedKey = key;
        post({ type: SITE_COMMENTS_DETACHED_MESSAGE, threadIds: detached });
      }
    };

    const updateSelectionPill = () => {
      if (activePinDiagram) {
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

    document.addEventListener(
      "pointermove",
      (ev) => {
        if (activePinDiagram || hoveringPinBtn) return;
        const found = findDiagramElement(ev.target);
        if (found) {
          if (hideHoverTimer) {
            clearTimeout(hideHoverTimer);
            hideHoverTimer = null;
          }
          if (hoveredDiagram !== found) {
            hoveredDiagram = found;
            renderDiagramControl();
          }
        } else if (hoveredDiagram && !hideHoverTimer) {
          hideHoverTimer = setTimeout(() => {
            hideHoverTimer = null;
            if (!hoveringPinBtn && !activePinDiagram) {
              hoveredDiagram = null;
              renderDiagramControl();
            }
          }, 140);
        }
      },
      { passive: true },
    );

    document.addEventListener("mouseup", () => setTimeout(updateSelectionPill, 15));
    document.addEventListener("keyup", () => setTimeout(updateSelectionPill, 15));

    document.addEventListener(
      "click",
      (ev) => {
        const path = ev.composedPath ? ev.composedPath() : [ev.target];
        if (path.some((n) => isOverlayNode(n))) return;

        if (activePinDiagram) {
          ev.preventDefault();
          ev.stopPropagation();
          const rect = activePinDiagram.getBoundingClientRect();
          const inside =
            ev.clientX >= rect.left &&
            ev.clientX <= rect.right &&
            ev.clientY >= rect.top &&
            ev.clientY <= rect.bottom;
          if (!inside) {
            setActivePinDiagram(null);
            return;
          }
          const xRatio = rect.width > 0 ? Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)) : 0.5;
          const yRatio = rect.height > 0 ? Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height)) : 0.5;
          const anchor: PointAnchor = {
            type: "point",
            selector: buildCssSelector(activePinDiagram),
            xRatio: Number(xRatio.toFixed(4)),
            yRatio: Number(yRatio.toFixed(4)),
            tagName: activePinDiagram.tagName.toLowerCase(),
            label: describeElement(activePinDiagram),
          };
          setActivePinDiagram(null);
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
      if (ev.key === "Escape" && activePinDiagram) {
        setActivePinDiagram(null);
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
      } else if (msg.type === SITE_COMMENTS_SCROLL_MESSAGE && typeof msg.threadId === "string") {
        const passedAnchor =
          msg.anchor && typeof msg.anchor === "object" ? (msg.anchor as FrameAnchor) : null;
        const found = threads.find((t) => t.id === msg.threadId);
        const anchor = passedAnchor ?? found?.anchor ?? null;

        const pulseAt = (x: number, y: number) => {
          const ring = document.createElement("div");
          ring.className = "focus-pulse";
          ring.style.left = `${x}px`;
          ring.style.top = `${y}px`;
          shadow.append(ring);
          setTimeout(() => ring.remove(), 720);
        };

        const scrollToRange = (range: Range) => {
          const rect = range.getBoundingClientRect();
          const el =
            range.startContainer instanceof Element
              ? range.startContainer
              : range.startContainer.parentElement;
          if (rect.height > 0 && document.scrollingElement && document.scrollingElement.scrollHeight > window.innerHeight) {
            const targetTop = Math.max(0, window.scrollY + rect.top + rect.height / 2 - window.innerHeight / 2);
            window.scrollTo({ top: targetTop, behavior: "smooth" });
          } else {
            el?.scrollIntoView({ behavior: "smooth", block: "center" });
          }
          setTimeout(() => {
            const updated = range.getBoundingClientRect();
            if (updated.width > 0 || updated.height > 0) {
              pulseAt(updated.left + updated.width / 2, updated.top + updated.height / 2);
            }
          }, 260);
        };

        let r = threadRanges.get(msg.threadId) ?? null;
        if (!r && anchor && anchor.type === "text") {
          const nodes = collectTextNodes();
          let fullText = "";
          for (const n of nodes) fullText += n.node.nodeValue ?? "";
          r = resolveTextRange(anchor, nodes, fullText);
        }

        if (r) {
          scrollToRange(r);
        } else if (anchor && anchor.type === "point") {
          const pos = resolvePoint(anchor);
          if (pos) {
            pos.el.scrollIntoView({ behavior: "smooth", block: "center" });
            setTimeout(() => {
              const updated = resolvePoint(anchor);
              if (updated) pulseAt(updated.x, updated.y);
            }, 260);
          }
        } else if (anchor && anchor.type === "page") {
          window.scrollTo({ top: 0, behavior: "smooth" });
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
