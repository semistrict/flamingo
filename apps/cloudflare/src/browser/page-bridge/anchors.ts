import type { SitePointAnchor, SiteTextAnchor } from "@flamingo/protocol";

export const DIAGRAM_SELECTOR = "svg, canvas, img, figure, [data-diagram], [data-visual], [role='img']";
export const MIN_DIAGRAM_WIDTH = 96;
export const MIN_DIAGRAM_HEIGHT = 64;

export interface TextEntry {
  node: Text;
  start: number;
  end: number;
}

export function isOverlayNode(node: EventTarget | Node | null): boolean {
  let cur: Node | null = node instanceof Node ? node : null;
  while (cur) {
    if (cur instanceof Element && cur.tagName.toLowerCase() === "flamingo-page-bridge") return true;
    cur = cur.parentNode;
  }
  return false;
}

export function isEditable(el: EventTarget | null): boolean {
  if (!(el instanceof Element)) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select" || tag === "option") return true;
  if ((el as HTMLElement).isContentEditable) return true;
  return Boolean(el.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']"));
}

export function isEligibleDiagram(el: Element): boolean {
  if (isOverlayNode(el)) return false;
  if (el.closest("button, a, nav, header")) return false;
  const rect = el.getBoundingClientRect();
  return rect.width >= MIN_DIAGRAM_WIDTH && rect.height >= MIN_DIAGRAM_HEIGHT;
}

export function findDiagramElement(target: EventTarget | null): Element | null {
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

export function buildCssSelector(el: Element): string {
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

export function describeElement(el: Element): string {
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

export function collectTextNodes(): TextEntry[] {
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

export function buildTextQuote(range: Range): SiteTextAnchor | null {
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

export function rangeFromOffsets(nodes: TextEntry[], start: number, end: number): Range | null {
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

export function resolveTextRange(anchor: SiteTextAnchor, nodes: TextEntry[], fullText: string): Range | null {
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

export function resolvePoint(anchor: SitePointAnchor): { el: Element; x: number; y: number } | null {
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
