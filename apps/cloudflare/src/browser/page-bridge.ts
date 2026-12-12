/**
 * `/__flamingo/page-bridge.js`: generic, zero-auth Flamingo Page Bridge injected into sandboxed
 * `flamingo:pages` HTML for shared views and extensions with `page:*` permissions.
 *
 * Exposes a Cap'n Web `PageBridgeRpcApi` over a dedicated `MessagePort` to the trusted Shell:
 *  - Unified Notion-style text selection action toolbar (merges actions across extensions)
 *  - Unified bottom-right diagram/visual hover action bar + diagram-scoped point placement
 *  - Non-destructive CSS Custom Highlight API layers (`::highlight(flamingo-ext-*)`)
 *  - Floating anchored pin markers repositioned on scroll/resize/DOM mutations
 *  - Smooth `scrollTo(anchor)` with focus pulse animation
 *  - Inherits the org's custom `:root` CSS variables automatically
 */

import { pageView } from "./view-page.ts";
import { newMessagePortRpcSession, RpcTarget, type RpcStub } from "capnweb";
import {
  sandboxBaseOf,
  SITE_PAGE_BRIDGE_CONNECT_MESSAGE,
  type ExtensionIconName,
  type ViewAction,
  type PageAnchor,
  type PageBridgeListenerApi,
  type PageBridgeRpcApi,
  type PageHighlightRangeSpec,
  type PageMarkerSpec,
  type PagePointAnchor,
  type PageSelectionActionSpec,
  type PageTextAnchor,
  type PageVisualActionSpec,
} from "@flamingo/protocol";

const SVG_NS = "http://www.w3.org/2000/svg";

const ICON_PATHS: Readonly<Record<ExtensionIconName, string[]>> = {
  comment: [
    "M2.5 3.5A1.5 1.5 0 0 1 4 2h8a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 12 11H6.5L3.25 13.75A.5.5 0 0 1 2.5 13.36V3.5Z",
  ],
  pin: [
    "M8 14.25s4.25-3.6 4.25-7.25a4.25 4.25 0 1 0-8.5 0c0 3.65 4.25 7.25 4.25 7.25Z",
    "M8 8.75a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5Z",
  ],
  sparkles: [
    "M8 2.25 9.4 6.6 13.75 8 9.4 9.4 8 13.75 6.6 9.4 2.25 8 6.6 6.6 8 2.25Z",
  ],
  check: ["M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z", "M5.5 8.15 7.2 9.85 10.6 6.4"],
  layers: ["M8 2.5 13.5 5.5 8 8.5 2.5 5.5 8 2.5Z", "M2.5 8.25 8 11.25 13.5 8.25", "M2.5 10.75 8 13.75 13.5 10.75"],
  puzzle: ["M6.5 3.25a1.5 1.5 0 1 1 3 0V4.5h2.5v2.5h1.25a1.5 1.5 0 1 1 0 3H12v2.5H9.5v-1.25a1.5 1.5 0 1 0-3 0V12.5H4V4.5h2.5V3.25Z"],
};

function svgIcon(name: ExtensionIconName | undefined, size = 13): SVGSVGElement {
  const paths = ICON_PATHS[name ?? "puzzle"] ?? ICON_PATHS.puzzle;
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

function isOverlayNode(node: EventTarget | Node | null): boolean {
  let cur: Node | null = node instanceof Node ? node : null;
  while (cur) {
    if (cur instanceof Element && cur.tagName.toLowerCase() === "flamingo-page-bridge") return true;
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
  let cur: Element | null = target.closest(DIAGRAM_SELECTOR);
  while (cur) {
    if (cur.tagName.toLowerCase() === "figure") {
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

function buildTextQuote(range: Range): PageTextAnchor | null {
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

function resolveTextRange(anchor: PageTextAnchor, nodes: TextEntry[], fullText: string): Range | null {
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

function resolvePoint(anchor: PagePointAnchor): { el: Element; x: number; y: number } | null {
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

interface ShellBridgeCallbackApi {
  onSelectionAction(ownerId: string, event: { actionId: string; anchor: PageAnchor; x: number; y: number }): void;
  onVisualAction(ownerId: string, event: { actionId: string; anchor: PageAnchor; x: number; y: number }): void;
  onHighlightClick(ownerId: string, itemId: string): void;
  onMarkerClick(ownerId: string, markerId: string): void;
  onMarkerHover(ownerId: string, markerId: string | null): void;
  onDetachedChange(ownerId: string, detachedIds: string[]): void;
}

(() => {
  if (window.top === window) return;
  const sandboxBase = sandboxBaseOf(location.pathname);
  if (!sandboxBase) return;
  const shellOrigin = new URL(location.href).origin;

  const mount = () => {
    if (!document.body || document.querySelector("flamingo-page-bridge")) return;

    const highlightCss = document.createElement("style");
    highlightCss.setAttribute("data-flamingo-page-bridge", "1");
    highlightCss.textContent = `
      ::highlight(flamingo-view) { background-color: var(--warning, #ffdb75); color: var(--warning-foreground, #271a0e); }
      ::highlight(flamingo-ext-hl) { background-color: color-mix(in oklch, var(--warning, #fbbf24) 26%, transparent); color: inherit; }
      ::highlight(flamingo-ext-hl-active) { background-color: color-mix(in oklch, var(--primary, #f472b6) 34%, transparent); color: inherit; }
      ::highlight(flamingo-ext-hl-draft) { background-color: color-mix(in oklch, var(--info, #38bdf8) 28%, transparent); color: inherit; }
      [data-flamingo-visual-target="1"], [data-flamingo-visual-target="1"] * { cursor: crosshair !important; }
    `;
    (document.head || document.documentElement).appendChild(highlightCss);

    const host = document.createElement("flamingo-page-bridge");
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
      .sel-bar {
        position: fixed; pointer-events: auto; display: none; align-items: center; gap: 2px;
        padding: 3px; border-radius: min(var(--radius, 0.625rem), 10px);
        background: var(--popover, oklch(0.195 0.02 264));
        border: 1px solid var(--border, oklch(0.29 0.024 264));
        box-shadow: 0 8px 24px rgba(0,0,0,0.22), 0 1px 3px rgba(0,0,0,0.12);
        max-width: calc(100vw - 16px); overflow-x: auto;
      }
      .sel-btn {
        all: unset; display: inline-flex; align-items: center; gap: 6px;
        padding: 4px 9px; border-radius: calc(min(var(--radius, 0.625rem), 10px) - 3px);
        color: var(--popover-foreground, oklch(0.955 0.008 264));
        font-family: inherit; font-size: 12px; font-weight: 500; letter-spacing: -0.005em;
        cursor: pointer; white-space: nowrap;
        transition: background 110ms ease, color 110ms ease;
      }
      .sel-btn:hover {
        background: var(--accent, oklch(0.26 0.026 264));
        color: var(--accent-foreground, var(--popover-foreground, #ffffff));
      }
      .diagram-outline {
        position: fixed; pointer-events: none; display: none;
        border-radius: var(--radius, 0.625rem);
        border: 1.5px dashed color-mix(in oklch, var(--primary, #f472b6) 75%, transparent);
        background: color-mix(in oklch, var(--primary, #f472b6) 5%, transparent);
      }
      .diagram-outline.visible { display: block; }
      .visual-bar {
        position: fixed; pointer-events: auto; display: none; align-items: center; gap: 4px;
        transform: translate(-100%, -100%);
      }
      .visual-bar.visible { display: inline-flex; }
      .visual-btn {
        all: unset; display: inline-flex; align-items: center; gap: 5px;
        padding: 5px 9px; border-radius: min(var(--radius, 0.625rem), 999px);
        background: color-mix(in oklch, var(--popover, oklch(0.195 0.02 264)) 94%, transparent);
        backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
        border: 1px solid var(--border, oklch(0.29 0.024 264));
        color: var(--popover-foreground, oklch(0.955 0.008 264));
        font-family: inherit; font-size: 11.5px; font-weight: 500; line-height: 1;
        cursor: pointer; user-select: none;
        box-shadow: 0 4px 14px rgba(0,0,0,0.18), 0 1px 2px rgba(0,0,0,0.1);
        transition: background 110ms ease, border-color 110ms ease, color 110ms ease;
      }
      .visual-btn:hover {
        border-color: color-mix(in oklch, var(--primary, #f472b6) 65%, var(--border, #444));
        background: var(--accent, oklch(0.26 0.026 264));
        color: var(--accent-foreground, var(--popover-foreground, #ffffff));
      }
      .visual-btn.placing {
        background: var(--primary, oklch(0.69 0.21 355));
        border-color: var(--primary, oklch(0.69 0.21 355));
        color: var(--primary-foreground, #ffffff);
      }
      .visual-btn .kbd {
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
      .pin-marker.has-dot::after {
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
    const visualBar = document.createElement("div");
    visualBar.className = "visual-bar";
    const selBar = document.createElement("div");
    selBar.className = "sel-bar";
    shadow.append(style, diagramOutline, pinsLayer, visualBar, selBar);
    document.body.appendChild(host);

    const selectionActionsByOwner = new Map<string, PageSelectionActionSpec[]>();
    const visualActionsByOwner = new Map<string, PageVisualActionSpec[]>();
    const highlightsByOwner = new Map<string, { items: PageHighlightRangeSpec[]; draft: PageTextAnchor | null }>();
    const markersByOwner = new Map<string, { markers: PageMarkerSpec[]; draft: PagePointAnchor | null }>();
    const resolvedRanges = new Map<string, { ownerId: string; itemId: string; range: Range }>();
    const lastDetachedByOwner = new Map<string, string>();

    let hoveredDiagram: Element | null = null;
    let activeVisualTarget: { el: Element; ownerId: string; action: PageVisualActionSpec } | null = null;
    let hoveringVisualBar = false;
    let hideHoverTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingRange: Range | null = null;
    let selectionFrame = 0;

    // Dismiss the fixed toolbar without clearing text the viewer may still want to copy or share.
    const dismissSelectionBar = () => {
      cancelAnimationFrame(selectionFrame);
      pendingRange = null;
      selBar.style.display = "none";
    };

    let shellCallbacks: RpcStub<ShellBridgeCallbackApi> | null = null;

    const pulseAt = (x: number, y: number) => {
      const ring = document.createElement("div");
      ring.className = "focus-pulse";
      ring.style.left = `${x}px`;
      ring.style.top = `${y}px`;
      shadow.append(ring);
      setTimeout(() => ring.remove(), 720);
    };

    const allVisualActions = (): Array<{ ownerId: string; action: PageVisualActionSpec }> => {
      const out: Array<{ ownerId: string; action: PageVisualActionSpec }> = [];
      for (const [ownerId, list] of visualActionsByOwner.entries()) {
        for (const action of list) out.push({ ownerId, action });
      }
      return out;
    };

    const allSelectionActions = (): Array<{ ownerId: string; action: PageSelectionActionSpec }> => {
      const out: Array<{ ownerId: string; action: PageSelectionActionSpec }> = [];
      for (const [ownerId, list] of selectionActionsByOwner.entries()) {
        for (const action of list) out.push({ ownerId, action });
      }
      return out;
    };

    const setActiveVisualTarget = (next: { el: Element; ownerId: string; action: PageVisualActionSpec } | null) => {
      if (activeVisualTarget && activeVisualTarget.el !== next?.el) {
        activeVisualTarget.el.removeAttribute("data-flamingo-visual-target");
      }
      activeVisualTarget = next;
      if (activeVisualTarget) {
        activeVisualTarget.el.setAttribute("data-flamingo-visual-target", "1");
        dismissSelectionBar();
      }
      renderVisualControl();
    };

    const renderVisualControl = () => {
      const actions = allVisualActions();
      const targetEl = activeVisualTarget?.el ?? hoveredDiagram;
      if (actions.length === 0 || !targetEl || !targetEl.isConnected) {
        visualBar.classList.remove("visible");
        diagramOutline.classList.remove("visible");
        return;
      }
      const rect = targetEl.getBoundingClientRect();
      const offscreen =
        rect.width < MIN_DIAGRAM_WIDTH ||
        rect.height < MIN_DIAGRAM_HEIGHT ||
        rect.bottom < 20 ||
        rect.top > window.innerHeight - 20 ||
        rect.right < 20 ||
        rect.left > window.innerWidth - 20;
      if (offscreen) {
        visualBar.classList.remove("visible");
        diagramOutline.classList.remove("visible");
        return;
      }

      const insetRight = Math.min(window.innerWidth - 8, Math.max(88, rect.right - 10));
      const insetBottom = Math.min(window.innerHeight - 8, Math.max(40, rect.bottom - 10));
      visualBar.style.left = `${insetRight}px`;
      visualBar.style.top = `${insetBottom}px`;
      visualBar.replaceChildren();

      if (activeVisualTarget) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "visual-btn placing";
        const kbd = document.createElement("span");
        kbd.className = "kbd";
        kbd.textContent = "Esc";
        btn.append(
          svgIcon(activeVisualTarget.action.icon ?? "pin", 12),
          document.createTextNode(activeVisualTarget.action.placingHint || "Click to place pin"),
          kbd,
        );
        btn.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          setActiveVisualTarget(null);
        });
        visualBar.append(btn);
        visualBar.classList.add("visible");
        diagramOutline.style.left = `${rect.left}px`;
        diagramOutline.style.top = `${rect.top}px`;
        diagramOutline.style.width = `${rect.width}px`;
        diagramOutline.style.height = `${rect.height}px`;
        diagramOutline.classList.add("visible");
      } else {
        for (const { ownerId, action } of actions) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "visual-btn";
          btn.append(svgIcon(action.icon ?? "pin", 12), document.createTextNode(action.label));
          btn.addEventListener("mousedown", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
          });
          btn.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            if (hoveredDiagram) setActiveVisualTarget({ el: hoveredDiagram, ownerId, action });
          });
          visualBar.append(btn);
        }
        visualBar.classList.add("visible");
        diagramOutline.classList.remove("visible");
      }
    };

    visualBar.addEventListener("mouseenter", () => {
      hoveringVisualBar = true;
      if (hideHoverTimer) {
        clearTimeout(hideHoverTimer);
        hideHoverTimer = null;
      }
    });
    visualBar.addEventListener("mouseleave", () => {
      hoveringVisualBar = false;
      if (!activeVisualTarget) {
        hideHoverTimer = setTimeout(() => {
          if (!hoveringVisualBar && !activeVisualTarget) {
            hoveredDiagram = null;
            renderVisualControl();
          }
        }, 120);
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
      resolvedRanges.clear();
      const detachedByOwner = new Map<string, string[]>();
      const addDetached = (ownerId: string, id: string) => {
        let list = detachedByOwner.get(ownerId);
        if (!list) {
          list = [];
          detachedByOwner.set(ownerId, list);
        }
        list.push(id);
      };

      const baseRanges: Range[] = [];
      const activeRanges: Range[] = [];
      const draftRanges: Range[] = [];

      let needsTextScan = false;
      for (const layer of highlightsByOwner.values()) {
        if (layer.items.length > 0 || layer.draft) {
          needsTextScan = true;
          break;
        }
      }
      if (needsTextScan) {
        const nodes = collectTextNodes();
        let fullText = "";
        for (const n of nodes) fullText += n.node.nodeValue ?? "";
        for (const [ownerId, layer] of highlightsByOwner.entries()) {
          if (!detachedByOwner.has(ownerId)) detachedByOwner.set(ownerId, []);
          for (const item of layer.items) {
            const r = resolveTextRange(item.anchor, nodes, fullText);
            if (r) {
              resolvedRanges.set(`${ownerId}:${item.id}`, { ownerId, itemId: item.id, range: r });
              if (item.variant === "active") activeRanges.push(r);
              else if (item.variant === "draft") draftRanges.push(r);
              else baseRanges.push(r);
            } else {
              addDetached(ownerId, item.id);
            }
          }
          if (layer.draft) {
            const dr = resolveTextRange(layer.draft, nodes, fullText);
            if (dr) draftRanges.push(dr);
          }
        }
      }

      const cssHighlights = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
      const HighlightCtor = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
      if (cssHighlights && HighlightCtor) {
        if (baseRanges.length > 0) cssHighlights.set("flamingo-ext-hl", new HighlightCtor(...baseRanges));
        else cssHighlights.delete("flamingo-ext-hl");
        if (activeRanges.length > 0) cssHighlights.set("flamingo-ext-hl-active", new HighlightCtor(...activeRanges));
        else cssHighlights.delete("flamingo-ext-hl-active");
        if (draftRanges.length > 0) cssHighlights.set("flamingo-ext-hl-draft", new HighlightCtor(...draftRanges));
        else cssHighlights.delete("flamingo-ext-hl-draft");
      }

      pinsLayer.replaceChildren();
      for (const [ownerId, layer] of markersByOwner.entries()) {
        if (!detachedByOwner.has(ownerId)) detachedByOwner.set(ownerId, []);
        for (const marker of layer.markers) {
          const pos = resolvePoint(marker.anchor);
          if (!pos) {
            addDetached(ownerId, marker.id);
            continue;
          }
          if (pos.x < -32 || pos.y < -32 || pos.x > window.innerWidth + 32 || pos.y > window.innerHeight + 32) {
            continue;
          }
          const pin = document.createElement("button");
          pin.type = "button";
          pin.className = `pin-marker${marker.active ? " active" : ""}${marker.dot ? " has-dot" : ""}`;
          pin.style.left = `${pos.x}px`;
          pin.style.top = `${pos.y}px`;
          pin.style.background = marker.color || "var(--primary, #f472b6)";
          pin.textContent = marker.label;
          if (marker.title) pin.title = marker.title;
          pin.addEventListener("click", (ev) => {
            ev.stopPropagation();
            void shellCallbacks?.onMarkerClick(ownerId, marker.id);
          });
          pin.addEventListener("mouseenter", () => void shellCallbacks?.onMarkerHover(ownerId, marker.id));
          pin.addEventListener("mouseleave", () => void shellCallbacks?.onMarkerHover(ownerId, null));
          pinsLayer.append(pin);
        }
        if (layer.draft) {
          const pos = resolvePoint(layer.draft);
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
      }

      renderVisualControl();

      for (const [ownerId, list] of detachedByOwner.entries()) {
        const key = [...list].sort().join(",");
        if (lastDetachedByOwner.get(ownerId) !== key) {
          lastDetachedByOwner.set(ownerId, key);
          void shellCallbacks?.onDetachedChange(ownerId, list);
        }
      }
    };

    const updateSelectionBar = () => {
      dismissSelectionBar();
      const actions = allSelectionActions();
      if (actions.length === 0 || activeVisualTarget) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !sel.toString().trim()) return;
      const range = sel.getRangeAt(0);
      const anc =
        range.commonAncestorContainer instanceof Element
          ? range.commonAncestorContainer
          : range.commonAncestorContainer.parentElement;
      if (!anc || isOverlayNode(anc) || isEditable(anc)) return;
      const rect = range.getBoundingClientRect();
      if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= innerHeight) return;
      pendingRange = range.cloneRange();
      selBar.replaceChildren();
      for (const { ownerId, action } of actions) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "sel-btn";
        btn.append(svgIcon(action.icon ?? "comment", 13), document.createTextNode(action.label));
        btn.addEventListener("mousedown", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
        });
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (!pendingRange) return;
          const anchor = buildTextQuote(pendingRange);
          if (!anchor) return;
          const r = pendingRange.getBoundingClientRect();
          window.getSelection()?.removeAllRanges();
          dismissSelectionBar();
          void shellCallbacks?.onSelectionAction(ownerId, {
            actionId: action.id,
            anchor,
            x: r.left,
            y: r.bottom + 10,
          });
        });
        selBar.append(btn);
      }
      selBar.style.display = "inline-flex";
      selBar.style.left = "0";
      const { width, height } = selBar.getBoundingClientRect();
      const above = rect.top - height - 8;
      const top = above >= 8 ? above : rect.bottom + 8;
      if (top + height > innerHeight - 8) return dismissSelectionBar();
      const left = rect.left + (rect.width - width) / 2;
      selBar.style.left = `${Math.max(8, Math.min(innerWidth - width - 8, left))}px`;
      selBar.style.top = `${top}px`;
    };

    document.addEventListener(
      "pointermove",
      (ev) => {
        if (activeVisualTarget || hoveringVisualBar || allVisualActions().length === 0) return;
        const found = findDiagramElement(ev.target);
        if (found) {
          if (hideHoverTimer) {
            clearTimeout(hideHoverTimer);
            hideHoverTimer = null;
          }
          if (hoveredDiagram !== found) {
            hoveredDiagram = found;
            renderVisualControl();
          }
        } else if (hoveredDiagram && !hideHoverTimer) {
          hideHoverTimer = setTimeout(() => {
            hideHoverTimer = null;
            if (!hoveringVisualBar && !activeVisualTarget) {
              hoveredDiagram = null;
              renderVisualControl();
            }
          }, 140);
        }
      },
      { passive: true },
    );

    const scheduleSelectionBar = () => {
      cancelAnimationFrame(selectionFrame);
      selectionFrame = requestAnimationFrame(updateSelectionBar);
    };
    document.addEventListener("mouseup", scheduleSelectionBar);
    document.addEventListener("keyup", (ev) => {
      if (ev.shiftKey || ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "a")) scheduleSelectionBar();
    });
    document.addEventListener("selectionchange", () => {
      if (window.getSelection()?.isCollapsed) dismissSelectionBar();
    });
    window.addEventListener("scroll", dismissSelectionBar, { capture: true, passive: true });
    window.addEventListener("resize", dismissSelectionBar);

    document.addEventListener(
      "click",
      (ev) => {
        const path = ev.composedPath ? ev.composedPath() : [ev.target];
        if (path.some((n) => isOverlayNode(n))) return;

        if (activeVisualTarget) {
          ev.preventDefault();
          ev.stopPropagation();
          const { el, ownerId, action } = activeVisualTarget;
          const rect = el.getBoundingClientRect();
          const inside =
            ev.clientX >= rect.left &&
            ev.clientX <= rect.right &&
            ev.clientY >= rect.top &&
            ev.clientY <= rect.bottom;
          if (!inside) {
            setActiveVisualTarget(null);
            return;
          }
          const xRatio = rect.width > 0 ? Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)) : 0.5;
          const yRatio = rect.height > 0 ? Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height)) : 0.5;
          const anchor: PagePointAnchor = {
            type: "point",
            selector: buildCssSelector(el),
            xRatio: Number(xRatio.toFixed(4)),
            yRatio: Number(yRatio.toFixed(4)),
            tagName: el.tagName.toLowerCase(),
            label: describeElement(el),
          };
          setActiveVisualTarget(null);
          void shellCallbacks?.onVisualAction(ownerId, {
            actionId: action.id,
            anchor,
            x: ev.clientX + 16,
            y: ev.clientY + 12,
          });
          return;
        }

        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        for (const { ownerId, itemId, range } of resolvedRanges.values()) {
          const rects = range.getClientRects();
          for (let i = 0; i < rects.length; i++) {
            const r = rects[i]!;
            if (ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom) {
              void shellCallbacks?.onHighlightClick(ownerId, itemId);
              return;
            }
          }
        }
      },
      true,
    );

    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        dismissSelectionBar();
        if (activeVisualTarget) setActiveVisualTarget(null);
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

    /* ----------------------------- Cap'n Web RPC Target ----------------------------- */

    const view = pageView(shadow, (exact) => {
      const nodes = collectTextNodes();
      return resolveTextRange({ type: "text", exact, prefix: "", suffix: "", selector: "" }, nodes,
        nodes.map(({ node }) => node.nodeValue).join(""));
    });
    class PageBridgeTarget extends RpcTarget implements PageBridgeRpcApi {
      async view(request: ViewAction) {
        return view.perform(request, location.pathname.slice(sandboxBase!.length, sandboxBase!.length + 512) || "/");
      }

      async followEdits(enabled: boolean) {
        view.follow(enabled);
      }

      async clearView() {
        view.clear();
      }

      async setSelectionActions(ownerId: string, actions: PageSelectionActionSpec[]): Promise<void> {
        if (actions.length === 0) selectionActionsByOwner.delete(ownerId);
        else selectionActionsByOwner.set(ownerId, actions);
      }

      async setVisualActions(ownerId: string, actions: PageVisualActionSpec[]): Promise<void> {
        if (actions.length === 0) visualActionsByOwner.delete(ownerId);
        else visualActionsByOwner.set(ownerId, actions);
        renderVisualControl();
      }

      async setHighlights(
        ownerId: string,
        items: PageHighlightRangeSpec[],
        draft: PageTextAnchor | null = null,
      ): Promise<void> {
        if (items.length === 0 && !draft) highlightsByOwner.delete(ownerId);
        else highlightsByOwner.set(ownerId, { items, draft });
        scheduleRender();
      }

      async setMarkers(
        ownerId: string,
        markers: PageMarkerSpec[],
        draft: PagePointAnchor | null = null,
      ): Promise<void> {
        if (markers.length === 0 && !draft) markersByOwner.delete(ownerId);
        else markersByOwner.set(ownerId, { markers, draft });
        scheduleRender();
      }

      async scrollTo(anchor: PageAnchor, opts?: { pulse?: boolean; itemId?: string }): Promise<void> {
        const shouldPulse = opts?.pulse !== false;
        if (anchor.type === "text") {
          let r: Range | null = null;
          if (opts?.itemId) {
            for (const entry of resolvedRanges.values()) {
              if (entry.itemId === opts.itemId) {
                r = entry.range;
                break;
              }
            }
          }
          if (!r) {
            const nodes = collectTextNodes();
            let fullText = "";
            for (const n of nodes) fullText += n.node.nodeValue ?? "";
            r = resolveTextRange(anchor, nodes, fullText);
          }
          if (r) {
            const rect = r.getBoundingClientRect();
            const el =
              r.startContainer instanceof Element ? r.startContainer : r.startContainer.parentElement;
            if (rect.height > 0 && document.scrollingElement && document.scrollingElement.scrollHeight > window.innerHeight) {
              const targetTop = Math.max(0, window.scrollY + rect.top + rect.height / 2 - window.innerHeight / 2);
              window.scrollTo({ top: targetTop, behavior: "smooth" });
            } else {
              el?.scrollIntoView({ behavior: "smooth", block: "center" });
            }
            if (shouldPulse) {
              setTimeout(() => {
                const updated = r!.getBoundingClientRect();
                if (updated.width > 0 || updated.height > 0) {
                  pulseAt(updated.left + updated.width / 2, updated.top + updated.height / 2);
                }
              }, 260);
            }
          }
        } else if (anchor.type === "point") {
          const pos = resolvePoint(anchor);
          if (pos) {
            pos.el.scrollIntoView({ behavior: "smooth", block: "center" });
            if (shouldPulse) {
              setTimeout(() => {
                const updated = resolvePoint(anchor);
                if (updated) pulseAt(updated.x, updated.y);
              }, 260);
            }
          }
        } else {
          window.scrollTo({ top: 0, behavior: "smooth" });
        }
      }

      async clearOwner(ownerId: string): Promise<void> {
        selectionActionsByOwner.delete(ownerId);
        visualActionsByOwner.delete(ownerId);
        highlightsByOwner.delete(ownerId);
        markersByOwner.delete(ownerId);
        lastDetachedByOwner.delete(ownerId);
        if (activeVisualTarget?.ownerId === ownerId) setActiveVisualTarget(null);
        scheduleRender();
      }
    }

    // Open a dedicated Cap'n Web MessageChannel to the Shell:
    //  - Page Bridge serves `PageBridgeTarget`
    //  - Shell serves `ShellBridgeCallbackApi` on the remote end
    const channel = new MessageChannel();
    shellCallbacks = newMessagePortRpcSession<ShellBridgeCallbackApi>(channel.port1, new PageBridgeTarget());
    parent.postMessage({ type: SITE_PAGE_BRIDGE_CONNECT_MESSAGE, sandboxBase }, shellOrigin, [channel.port2]);
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount, { once: true });
  } else {
    mount();
  }
})();

export type { PageBridgeListenerApi, ShellBridgeCallbackApi };
