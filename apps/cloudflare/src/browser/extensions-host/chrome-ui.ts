import {
  EXT_APPEARANCE_MESSAGE,
  type ExtensionIconName,
  type ExtensionManifest,
  type ThemeAppearance,
} from "@flamingo/protocol";
import { SITE_SANDBOX_FLAGS, type ShellExtensionMount } from "../../sites/shell-config.ts";
import type { MountedExtensionState, PopoverSlot } from "./types.ts";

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
  puzzle: [
    "M6.5 3.25a1.5 1.5 0 1 1 3 0V4.5h2.5v2.5h1.25a1.5 1.5 0 1 1 0 3H12v2.5H9.5v-1.25a1.5 1.5 0 1 0-3 0V12.5H4V4.5h2.5V3.25Z",
  ],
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

const CONTROLS_CSS = `
    :host {
      all: initial; display: inline-flex; align-items: center; gap: 6px;
      font-family: var(--font-sans, "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
      font-size: 12px; color: var(--foreground, #f4f4f8);
    }
    :host([data-floating="1"]) {
      position: fixed; top: 12px; right: 12px; z-index: 2147483001;
      transition: right 180ms cubic-bezier(0.2, 0, 0, 1);
    }
    :host([data-floating="1"][data-sidebar-open="1"]) {
      right: calc(var(--flamingo-ext-sidebar-width, 0px) + 12px);
    }
    @media (max-width: 819px) {
      :host([data-floating="1"][data-sidebar-open="1"]) { right: 12px; }
    }
    .btn {
      all: unset; display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px;
      border-radius: 999px; background: color-mix(in oklch, var(--foreground, #ffffff) 6%, transparent);
      border: 1px solid var(--border, rgba(255, 255, 255, 0.12)); color: var(--foreground, #e4e6f2); font-family: inherit;
      font-size: 12px; font-weight: 500; cursor: pointer; user-select: none;
      transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
    }
    .btn:hover {
      background: color-mix(in oklch, var(--foreground, #ffffff) 12%, transparent);
      border-color: color-mix(in oklch, var(--foreground, #ffffff) 24%, transparent);
    }
    .btn.active {
      background: color-mix(in oklch, var(--primary, #f472b6) 20%, transparent);
      border-color: color-mix(in oklch, var(--primary, #f472b6) 60%, transparent);
      color: var(--foreground, #ffffff);
    }
    :host([data-floating="1"]) .btn {
      padding: 6px 11px; border-radius: min(var(--radius, 0.625rem), 999px);
      background: color-mix(in oklch, var(--popover, oklch(0.195 0.02 264)) 94%, transparent);
      backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
      border: 1px solid var(--border, oklch(0.29 0.024 264));
      color: var(--popover-foreground, oklch(0.955 0.008 264));
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
    }
    :host([data-floating="1"]) .btn:hover {
      background: var(--accent, oklch(0.26 0.026 264));
      color: var(--accent-foreground, var(--popover-foreground, #ffffff));
    }
    .badge {
      display: inline-flex; align-items: center; justify-content: center; min-width: 17px; height: 17px;
      padding: 0 5px; border-radius: 999px;
      background: var(--primary, oklch(0.69 0.21 355));
      color: var(--primary-foreground, #ffffff);
      font-size: 10.5px; font-weight: 600; font-variant-numeric: tabular-nums;
    }
    .badge.zero {
      background: var(--muted, rgba(255, 255, 255, 0.12));
      color: var(--muted-foreground, rgba(255, 255, 255, 0.62));
    }
    :host([data-floating="1"]) .badge.zero {
      background: var(--muted, oklch(0.22 0.018 264));
      color: var(--muted-foreground, oklch(0.68 0.024 264));
    }
    @media (max-width: 620px) {
      :host(:not([data-floating])) .btn { padding: 6px 8px; }
      :host(:not([data-floating])) .btn-label {
        position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%);
      }
      :host(:not([data-floating])) .badge.zero { display: none; }
    }
  `;

const HOST_LAYER_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .sidebar-shell {
      position: fixed; top: var(--flamingo-chrome-height, 0px); right: 0; bottom: 0;
      width: 360px; max-width: 94vw;
      background: var(--background, oklch(0.145 0.014 264));
      border-left: 1px solid var(--border, oklch(0.29 0.024 264));
      pointer-events: auto; display: block;
      transform: translateX(100%);
      transition: transform 180ms cubic-bezier(0.2, 0, 0, 1);
      overflow: hidden;
    }
    @media (max-width: 819px) {
      .sidebar-shell { box-shadow: -12px 0 36px rgba(0, 0, 0, 0.3); }
    }
    .sidebar-shell.open { transform: translateX(0); }
    .sidebar-frame { width: 100%; height: 100%; border: 0; display: block; background: transparent; }
    .popover-backdrop {
      position: fixed; inset: 0; pointer-events: auto; background: transparent; z-index: 20;
    }
    .popover-shell {
      position: fixed; pointer-events: auto; z-index: 21;
      border-radius: calc(var(--radius, 0.625rem) + 2px);
      overflow: hidden;
      border: 1px solid var(--border, oklch(0.29 0.024 264));
      background: var(--popover, oklch(0.195 0.02 264));
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.28), 0 2px 6px rgba(0, 0, 0, 0.12);
      opacity: 0;
      transform: translateY(4px) scale(0.985);
      transition: opacity 140ms cubic-bezier(0.2, 0, 0, 1), transform 140ms cubic-bezier(0.2, 0, 0, 1);
      will-change: opacity, transform;
    }
    .popover-shell.warm {
      visibility: hidden;
      pointer-events: none;
      left: -9999px;
      top: -9999px;
      transition: none;
    }
    .popover-shell.open {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
    .popover-frame { width: 100%; height: 100%; border: 0; display: block; background: transparent; }
  `;

export function createControlsHost(): { controlsHost: HTMLElement; controlsShadow: ShadowRoot } {
  const controlsHost = document.createElement("flamingo-ext-controls");
  controlsHost.setAttribute("slot", "actions");
  const controlsShadow = controlsHost.attachShadow({ mode: "open" });
  const controlsStyle = document.createElement("style");
  controlsStyle.textContent = CONTROLS_CSS;
  controlsShadow.append(controlsStyle);
  return { controlsHost, controlsShadow };
}

export function createHostLayer(): { hostEl: HTMLElement; hostShadow: ShadowRoot } {
  const hostEl = document.createElement("flamingo-ext-layer");
  hostEl.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147482995;display:block;";
  const hostShadow = hostEl.attachShadow({ mode: "open" });
  const hostStyle = document.createElement("style");
  hostStyle.textContent = HOST_LAYER_CSS;
  hostShadow.append(hostStyle);
  document.body.appendChild(hostEl);
  return { hostEl, hostShadow };
}

export function attachControlsHost(controlsHost: HTMLElement, mounts: readonly ShellExtensionMount[]): void {
  if (!mounts.some((m) => m.manifest.surfaces.topbar)) return;
  const chromeHost = document.querySelector("flamingo-chrome");
  if (chromeHost) {
    controlsHost.removeAttribute("data-floating");
    chromeHost.appendChild(controlsHost);
  } else {
    controlsHost.setAttribute("data-floating", "1");
    document.body.appendChild(controlsHost);
  }
}

export function pushAppearanceToIframe(
  iframe: HTMLIFrameElement | null,
  sandboxBase: string,
  appearance: ThemeAppearance,
): void {
  if (!iframe?.contentWindow) return;
  iframe.contentWindow.postMessage(
    { type: EXT_APPEARANCE_MESSAGE, sandboxBase, appearance },
    "*",
  );
}

export function focusPopoverFrame(popFrame: HTMLIFrameElement, sandboxBase: string): void {
  popFrame.focus({ preventScroll: true });
  try {
    popFrame.contentWindow?.focus();
  } catch {
    // ignore cross-origin focus errors
  }
  popFrame.contentWindow?.postMessage(
    { type: "flamingo:ext-popover-focus", sandboxBase },
    "*",
  );
}

export function createPopoverSlot(
  state: MountedExtensionState,
  entry: string,
  warm: boolean,
  hostShadow: ShadowRoot,
  getAppearance: () => ThemeAppearance,
): PopoverSlot {
  let resolveState!: (value: unknown) => void;
  const statePromise = new Promise<unknown>((resolve) => {
    resolveState = resolve;
  });
  const shell = document.createElement("div");
  shell.className = warm ? "popover-shell warm" : "popover-shell";
  const popSurface = state.mount.manifest.surfaces.popover;
  shell.style.width = `${popSurface?.width ?? 324}px`;
  shell.style.height = `${popSurface?.height ?? 192}px`;

  const popFrame = document.createElement("iframe");
  popFrame.className = "popover-frame";
  popFrame.tabIndex = 0;
  popFrame.sandbox.value = SITE_SANDBOX_FLAGS;
  popFrame.allow = "clipboard-write";
  popFrame.src = `${state.mount.sandboxBase}/${entry}`;

  const slot: PopoverSlot = {
    entry,
    shell,
    frame: popFrame,
    statePromise,
    resolveState,
    onDone: () => {},
    active: !warm,
  };

  popFrame.addEventListener("load", () => {
    pushAppearanceToIframe(popFrame, state.mount.sandboxBase, getAppearance());
    if (slot.active) {
      focusPopoverFrame(popFrame, state.mount.sandboxBase);
    }
  });
  shell.append(popFrame);
  hostShadow.append(shell);
  return slot;
}

export function warmPopoverFor(
  state: MountedExtensionState,
  hostShadow: ShadowRoot,
  getAppearance: () => ThemeAppearance,
): void {
  const popSurface = state.mount.manifest.surfaces.popover;
  if (!popSurface || state.warmPopover) return;
  state.warmPopover = createPopoverSlot(state, popSurface.entry, true, hostShadow, getAppearance);
}

export function ensureSidebarLoaded(state: MountedExtensionState): void {
  if (state.sidebarLoaded || !state.mount.manifest.surfaces.sidebar) return;
  state.sidebarLoaded = true;
  const entry = state.mount.manifest.surfaces.sidebar.entry;
  if (state.sidebarFrame) {
    state.sidebarFrame.src = `${state.mount.sandboxBase}/${entry}`;
  }
}

export function mountExtensionSurfacesDom(opts: {
  mount: ShellExtensionMount;
  controlsShadow: ShadowRoot;
  hostShadow: ShadowRoot;
  onToggleSidebar: (extId: string) => void;
  getAppearance: () => ThemeAppearance;
}): {
  topbarBtn: HTMLButtonElement | null;
  badgeEl: HTMLSpanElement | null;
  sidebarFrame: HTMLIFrameElement | null;
  sidebarWidth: number;
} {
  const { mount, controlsShadow, hostShadow, onToggleSidebar, getAppearance } = opts;
  const manifest: ExtensionManifest = mount.manifest;
  const sidebarWidth = manifest.surfaces.sidebar?.width ?? 360;

  let topbarBtn: HTMLButtonElement | null = null;
  let badgeEl: HTMLSpanElement | null = null;
  if (manifest.surfaces.topbar) {
    topbarBtn = document.createElement("button");
    topbarBtn.type = "button";
    topbarBtn.className = "btn";
    topbarBtn.title = manifest.description || manifest.name;
    topbarBtn.append(svgIcon(manifest.surfaces.topbar.icon, 13));
    const lbl = document.createElement("span");
    lbl.className = "btn-label";
    lbl.textContent = manifest.surfaces.topbar.label;
    topbarBtn.append(lbl);
    if (manifest.surfaces.topbar.badge) {
      badgeEl = document.createElement("span");
      badgeEl.className = "badge zero";
      badgeEl.textContent = "0";
      topbarBtn.append(badgeEl);
    }
    topbarBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      onToggleSidebar(mount.id);
    });
    controlsShadow.append(topbarBtn);
  }

  let sidebarFrame: HTMLIFrameElement | null = null;
  if (manifest.surfaces.sidebar) {
    const shellDiv = document.createElement("div");
    shellDiv.className = "sidebar-shell";
    shellDiv.style.width = `${sidebarWidth}px`;
    sidebarFrame = document.createElement("iframe");
    sidebarFrame.className = "sidebar-frame";
    sidebarFrame.title = manifest.name;
    sidebarFrame.sandbox.value = SITE_SANDBOX_FLAGS;
    sidebarFrame.allow = "clipboard-write";
    sidebarFrame.addEventListener("load", () =>
      pushAppearanceToIframe(sidebarFrame, mount.sandboxBase, getAppearance()),
    );
    shellDiv.append(sidebarFrame);
    hostShadow.append(shellDiv);
  }

  return { topbarBtn, badgeEl, sidebarFrame, sidebarWidth };
}
