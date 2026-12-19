export { COMMENTS_LAYER_CSS, COMMENTS_SIDEBAR_WIDTH_PX } from "./styles-layer.ts";

const SVG_NS = "http://www.w3.org/2000/svg";

export const ICONS = {
  comment: [
    "M2.5 3.5A1.5 1.5 0 0 1 4 2h8a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 12 11H6.5L3.25 13.75A.5.5 0 0 1 2.5 13.36V3.5Z",
  ],
  pin: [
    "M8 14.25s4.25-3.6 4.25-7.25a4.25 4.25 0 1 0-8.5 0c0 3.65 4.25 7.25 4.25 7.25Z",
    "M8 8.75a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5Z",
  ],
  plus: ["M8 3.25v9.5", "M3.25 8h9.5"],
  close: ["M4 4l8 8", "M12 4l-8 8"],
  checkCircle: ["M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z", "M5.5 8.15 7.2 9.85 10.6 6.4"],
  reopen: ["M3.5 7.5A4.75 4.75 0 1 1 4.9 11.1", "M3.5 4.25V7.5H6.75"],
  smilePlus: [
    "M8 13.75A5.75 5.75 0 1 1 13.75 8",
    "M5.75 9.5c.6.8 1.35 1.2 2.25 1.2.9 0 1.65-.4 2.25-1.2",
    "M6 6.5h.01",
    "M10 6.5h.01",
    "M12.5 10.5v3.5",
    "M10.75 12.25h3.5",
  ],
  edit: ["M11.35 2.65a1.5 1.5 0 0 1 2.12 2.12L6.2 12.04l-3.05.93.93-3.05 7.27-7.27Z"],
  trash: [
    "M3.25 4.5h9.5",
    "M6.25 4.5V3.25A.75.75 0 0 1 7 2.5h2a.75.75 0 0 1 .75.75V4.5",
    "M4.5 4.5l.6 8.2a1 1 0 0 0 1 .93h3.8a1 1 0 0 0 1-.93l.6-8.2",
  ],
  send: ["M8 12.25V3.75", "M4.5 7.25 8 3.75l3.5 3.5"],
  page: ["M4 2.5h5.25L12.5 5.75V13.5H4V2.5Z", "M9.25 2.5v3.25H12.5"],
} as const;

export function svgIcon(paths: readonly string[], size = 14): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.55");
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

export const CONTROLS_CSS = `
  :host {
    all: initial; display: inline-flex; align-items: center; gap: 6px;
    font-family: var(--font-sans, "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
    font-size: 12px; line-height: 1; color: var(--foreground, #f4f4f8);
  }
  .btn {
    all: unset; box-sizing: border-box; height: 28px; display: inline-flex; align-items: center; gap: 6px; padding: 0 10px;
    border-radius: 999px; background: color-mix(in oklch, var(--foreground, #ffffff) 5%, transparent);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.1)); color: var(--foreground, #d4d6e4); font-family: inherit;
    font-size: 12px; font-weight: 500; line-height: 1; white-space: nowrap; cursor: pointer; user-select: none;
    transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
  }
  .btn:hover {
    background: color-mix(in oklch, var(--foreground, #ffffff) 10%, transparent);
    border-color: color-mix(in oklch, var(--foreground, #ffffff) 22%, transparent);
  }
  .btn:focus-visible {
    outline: 2px solid var(--primary, #ff6b9d);
    outline-offset: 2px;
  }
  .btn.active {
    background: color-mix(in oklch, var(--primary, #f472b6) 18%, transparent);
    border-color: color-mix(in oklch, var(--primary, #f472b6) 52%, transparent);
    color: var(--foreground, #ffffff);
  }
  .badge {
    display: inline-flex; align-items: center; justify-content: center; min-width: 16px; height: 16px;
    padding: 0 5px; border-radius: 999px;
    background: var(--primary, oklch(0.69 0.21 355));
    color: var(--primary-foreground, #ffffff);
    font-size: 10px; font-weight: 600; line-height: 1; font-variant-numeric: tabular-nums;
  }
  .badge.zero {
    background: var(--muted, rgba(255, 255, 255, 0.12));
    color: var(--muted-foreground, rgba(255, 255, 255, 0.62));
  }
  @media (max-width: 620px) {
    .btn { min-width: 28px; height: 28px; padding: 0 7px; justify-content: center; gap: 4px; }
    .btn-label {
      position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%);
    }
    .badge.zero { display: none; }
  }
`;
