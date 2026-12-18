import type { ExtensionIconName } from "@flamingo/protocol";
import type { PageBridgeDom } from "./types.ts";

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

export function svgIcon(name: ExtensionIconName | undefined, size = 13): SVGSVGElement {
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

const HIGHLIGHT_CSS = `
      ::highlight(flamingo-view) { background-color: var(--warning, #ffdb75); color: var(--warning-foreground, #271a0e); }
      ::highlight(flamingo-ext-hl) { background-color: color-mix(in oklch, var(--warning, #fbbf24) 26%, transparent); color: inherit; }
      ::highlight(flamingo-ext-hl-active) { background-color: color-mix(in oklch, var(--primary, #f472b6) 34%, transparent); color: inherit; }
      ::highlight(flamingo-ext-hl-draft) { background-color: color-mix(in oklch, var(--info, #38bdf8) 28%, transparent); color: inherit; }
      [data-flamingo-visual-target="1"], [data-flamingo-visual-target="1"] * { cursor: crosshair !important; }
    `;

const OVERLAY_CSS = `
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

export function createPageBridgeDom(): PageBridgeDom {
  const highlightCss = document.createElement("style");
  highlightCss.setAttribute("data-flamingo-page-bridge", "1");
  highlightCss.textContent = HIGHLIGHT_CSS;
  (document.head || document.documentElement).appendChild(highlightCss);

  const host = document.createElement("flamingo-page-bridge");
  host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147482990;display:block;";
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = OVERLAY_CSS;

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

  return { host, shadow, pinsLayer, diagramOutline, visualBar, selBar };
}

export function pulseAt(shadow: ShadowRoot, x: number, y: number): void {
  const ring = document.createElement("div");
  ring.className = "focus-pulse";
  ring.style.left = `${x}px`;
  ring.style.top = `${y}px`;
  shadow.append(ring);
  setTimeout(() => ring.remove(), 720);
}
