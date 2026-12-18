/** Shared utilities, Shadow DOM stylesheet cache, and Top Layer positioning for `/__flamingo/ui.js`. */

const sheetCache = new Map<string, CSSStyleSheet>();

export const SHARED_SHADOW_RESET = `
*, *::before, *::after { box-sizing: border-box; }
:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--background), 0 0 0 4px var(--ring); }
svg { display: block; flex-shrink: 0; }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.001ms !important;
    transition-duration: 0.001ms !important;
  }
}
`;

export function adoptStyles(shadow: ShadowRoot, css: string): void {
  if ("adoptedStyleSheets" in shadow && typeof CSSStyleSheet !== "undefined") {
    let sheet = sheetCache.get(css);
    if (!sheet) {
      sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      sheetCache.set(css, sheet);
    }
    shadow.adoptedStyleSheets = [sheet];
    return;
  }
  const style = document.createElement("style");
  style.textContent = css;
  shadow.appendChild(style);
}

export function defineElement(tag: string, ctor: CustomElementConstructor): void {
  if (typeof customElements !== "undefined" && !customElements.get(tag)) {
    customElements.define(tag, ctor);
  }
}

export function safeShowPopover(el: HTMLElement): void {
  try {
    if (typeof el.showPopover === "function" && !el.matches(":popover-open")) {
      el.showPopover();
    }
  } catch {
    el.setAttribute("data-open", "");
  }
}

export function safeHidePopover(el: HTMLElement): void {
  try {
    if (typeof el.hidePopover === "function" && el.matches(":popover-open")) {
      el.hidePopover();
    }
  } catch {
    el.removeAttribute("data-open");
  }
}

export function isPopoverOpen(el: HTMLElement): boolean {
  try {
    return el.matches(":popover-open");
  } catch {
    return el.hasAttribute("data-open");
  }
}

export type FloatingSide = "bottom" | "top" | "left" | "right";
export type FloatingAlign = "start" | "center" | "end";

export interface PositionOptions {
  side?: FloatingSide;
  align?: FloatingAlign;
  offset?: number;
  margin?: number;
  matchAnchorWidth?: boolean;
  maxHeightCap?: number;
}

/**
 * Position a `position: fixed` Top Layer popover relative to `anchor` with automatic
 * flip when viewport space is tight and horizontal/vertical viewport clamping.
 */
export function positionFloating(anchor: Element, panel: HTMLElement, opts: PositionOptions = {}): FloatingSide {
  const {
    side = "bottom",
    align = "start",
    offset = 6,
    margin = 8,
    matchAnchorWidth = false,
    maxHeightCap = 320,
  } = opts;

  const anchorRect = anchor.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  if (matchAnchorWidth) {
    panel.style.minWidth = `${Math.max(Math.round(anchorRect.width), 120)}px`;
  }

  // Measure natural size after popover is shown in Top Layer.
  panel.style.maxHeight = `${Math.max(120, Math.min(maxHeightCap, vh - margin * 2))}px`;
  const panelRect = panel.getBoundingClientRect();
  const pw = panelRect.width || Math.max(anchorRect.width, 160);
  const ph = panelRect.height || 180;

  const spaceBelow = vh - anchorRect.bottom - offset - margin;
  const spaceAbove = anchorRect.top - offset - margin;
  const spaceRight = vw - anchorRect.right - offset - margin;
  const spaceLeft = anchorRect.left - offset - margin;

  let resolvedSide: FloatingSide = side;
  if (side === "bottom" && spaceBelow < ph && spaceAbove > spaceBelow) {
    resolvedSide = "top";
  } else if (side === "top" && spaceAbove < ph && spaceBelow > spaceAbove) {
    resolvedSide = "bottom";
  } else if (side === "right" && spaceRight < pw && spaceLeft > spaceRight) {
    resolvedSide = "left";
  } else if (side === "left" && spaceLeft < pw && spaceRight > spaceLeft) {
    resolvedSide = "right";
  }

  let top = 0;
  let left = 0;

  if (resolvedSide === "bottom" || resolvedSide === "top") {
    const availH = resolvedSide === "bottom" ? spaceBelow : spaceAbove;
    const clampedMaxH = Math.max(110, Math.min(maxHeightCap, Math.floor(availH)));
    panel.style.maxHeight = `${clampedMaxH}px`;
    const effectiveH = Math.min(ph, clampedMaxH);
    top = resolvedSide === "bottom" ? anchorRect.bottom + offset : anchorRect.top - effectiveH - offset;

    if (align === "start") left = anchorRect.left;
    else if (align === "end") left = anchorRect.right - pw;
    else left = anchorRect.left + (anchorRect.width - pw) / 2;
  } else {
    left = resolvedSide === "right" ? anchorRect.right + offset : anchorRect.left - pw - offset;
    if (align === "start") top = anchorRect.top;
    else if (align === "end") top = anchorRect.bottom - ph;
    else top = anchorRect.top + (anchorRect.height - ph) / 2;
  }

  const clampedLeft = Math.max(margin, Math.min(left, vw - pw - margin));
  const clampedTop = Math.max(margin, Math.min(top, vh - Math.min(ph, vh - margin * 2) - margin));

  panel.style.left = `${Math.round(clampedLeft)}px`;
  panel.style.top = `${Math.round(clampedTop)}px`;
  panel.dataset.side = resolvedSide;
  return resolvedSide;
}

/** Attach scroll/resize repositioning while a floating panel is open. Returns a cleanup function. */
export function trackFloatingPosition(update: () => void): () => void {
  const onMove = () => update();
  window.addEventListener("resize", onMove, { passive: true });
  window.addEventListener("scroll", onMove, { capture: true, passive: true });
  return () => {
    window.removeEventListener("resize", onMove);
    window.removeEventListener("scroll", onMove, { capture: true });
  };
}

let uidCounter = 0;
export function nextUid(prefix: string): string {
  uidCounter += 1;
  return `fl-${prefix}-${uidCounter}`;
}

export function createSvg(paths: string, size = 15, extraAttrs = ""): SVGSVGElement {
  const tpl = document.createElement("template");
  tpl.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extraAttrs}>${paths}</svg>`;
  return tpl.content.firstElementChild as SVGSVGElement;
}
