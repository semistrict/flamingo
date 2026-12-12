/**
 * Generic Shell Extension Host for Flamingo hosted sites.
 *
 * Mounts any installed extension (org-wide or database-scoped) with zero built-in vs. user-built
 * distinction:
 *  - Renders each extension's declared `topbar` button & badge in `<flamingo-chrome slot="actions">`
 *    (or floating top-right when `hideChrome: true`).
 *  - Hosts each extension's `sidebar` and `popover` UI inside opaque-origin sandboxed iframes
 *    served from `/sandbox-ext/<token>/...` (R2 unpacked release artifacts).
 *  - Mediates all communication via Cap'n Web (`RpcTarget` / `newMessagePortRpcSession`):
 *      * Extension iframe  <-> Shell (`ExtensionHostApi` / `ExtensionPopoverHostApi`)
 *      * Shell             <-> Worker (`FlamingoRpcRoot.extension(...)` attenuated DB capability)
 *      * Shell             <-> Page Bridge (`PageBridgeRpcApi` membrane that survives navigations)
 */

import { newMessagePortRpcSession, RpcTarget, type RpcStub } from "capnweb";
import type { HttpTransport } from "@flamingo/client";
import {
  EXT_APPEARANCE_MESSAGE,
  EXT_CONNECT_MESSAGE,
  EXT_POPOVER_CONNECT_MESSAGE,
  extensionIdFromPath,
  FlamingoError,
  toFlamingoError,
  type ExtensionCacheApi,
  type ExtensionDatabaseRpcApi,
  type ExtensionHostApi,
  type ExtensionIconName,
  type ExtensionInfo,
  type ExtensionManifest,
  type ExtensionPageApi,
  type ExtensionPermission,
  type ExtensionPopoverHostApi,
  type ExtensionPopoverOpenOptions,
  type ExtensionUiApi,
  type FlamingoRpcRootApi,
  type LiveQueryServerFrame,
  type LiveQuerySubscribeFrame,
  type PageAnchor,
  type PageAnchorTriggerEvent,
  type PageBridgeRpcApi,
  type PageHighlightRangeSpec,
  type PageMarkerSpec,
  type PagePointAnchor,
  type PageSelectionActionSpec,
  type PageTextAnchor,
  type PageVisualActionSpec,
  type PresenceViewer,
  type SiteSubscription,
  type ThemeAppearance,
} from "@flamingo/protocol";
import { createScopedShellCache, type ScopedShellCache } from "./cache.ts";
import { SITE_SANDBOX_FLAGS, type ShellConfig, type ShellExtensionMount } from "../sites/shell-config.ts";
import type { ShellBridgeCallbackApi } from "./page-bridge.ts";

export interface ExtensionsHostHandle {
  connectPageBridge(port: MessagePort): RpcStub<PageBridgeRpcApi>;
  handleWindowMessage(event: MessageEvent): boolean;
  routeChanged(route: string): void;
  setAppearance(appearance: ThemeAppearance): void;
  pageUnloaded(): void;
}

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

class Subscription extends RpcTarget implements SiteSubscription {
  constructor(private readonly onClose: () => void) {
    super();
  }
  close(): void {
    this.onClose();
  }
  [Symbol.dispose](): void {
    this.onClose();
  }
}

async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new Error(JSON.stringify(toFlamingoError(err).toEnvelope()));
  }
}

interface PopoverSlot {
  entry: string;
  shell: HTMLDivElement;
  frame: HTMLIFrameElement;
  statePromise: Promise<unknown>;
  resolveState: (value: unknown) => void;
  onDone: (value: unknown) => void;
  active: boolean;
}

interface MountedExtensionState {
  mount: ShellExtensionMount;
  permissions: Set<ExtensionPermission>;
  sidebarFrame: HTMLIFrameElement | null;
  sidebarLoaded: boolean;
  sidebarWidth: number;
  topbarBtn: HTMLButtonElement | null;
  badgeEl: HTMLSpanElement | null;
  sidebarListeners: Set<RpcStub<(open: boolean) => void>>;
  routeListeners: Set<RpcStub<(route: string) => void>>;
  presenceListeners: Set<RpcStub<(viewers: PresenceViewer[]) => void>>;
  // Cached Page Bridge state replayed whenever the page reloads/navigates
  selectionActions: PageSelectionActionSpec[];
  onSelectionTrigger: RpcStub<(event: PageAnchorTriggerEvent) => void> | null;
  visualActions: PageVisualActionSpec[];
  onVisualTrigger: RpcStub<(event: PageAnchorTriggerEvent) => void> | null;
  highlights: PageHighlightRangeSpec[];
  highlightDraft: PageTextAnchor | null;
  onHighlightClick: RpcStub<(itemId: string) => void> | null;
  onHighlightDetached: RpcStub<(detachedIds: string[]) => void> | null;
  markers: PageMarkerSpec[];
  markerDraft: PagePointAnchor | null;
  onMarkerClick: RpcStub<(markerId: string) => void> | null;
  onMarkerHover: RpcStub<(markerId: string | null) => void> | null;
  onMarkerDetached: RpcStub<(detachedIds: string[]) => void> | null;
  pendingScroll: { anchor: PageAnchor; opts?: { pulse?: boolean; itemId?: string } } | null;
  // Pre-warmed standby popover iframe ready for 0ms instant open
  warmPopover: PopoverSlot | null;
  // Active popover if opened by this extension
  popover: {
    slot: PopoverSlot;
    close: (value: unknown) => void;
  } | null;
}

export function mountExtensionsHost(opts: {
  config: ShellConfig;
  frame: HTMLIFrameElement;
  http: HttpTransport;
  serverRoot: () => RpcStub<FlamingoRpcRootApi>;
  initialAppearance: ThemeAppearance;
}): ExtensionsHostHandle {
  const { config, frame, http, serverRoot } = opts;
  const mounts = config.extensions ?? [];

  let currentRoute = currentRouteFromLocation();
  let currentAppearance: ThemeAppearance = opts.initialAppearance;
  let presenceViewers: PresenceViewer[] = [];
  let activeSidebarExtId: string | null = null;
  let pageBridge: RpcStub<PageBridgeRpcApi> | null = null;
  let pageBridgePort: MessagePort | null = null;

  function currentRouteFromLocation(): string {
    const pathname = location.pathname || "/";
    if (pathname.startsWith(config.siteBase)) {
      const rest = pathname.slice(config.siteBase.length);
      return rest.startsWith("/") ? rest : `/${rest}`;
    }
    return "/";
  }

  /* ----------------------------- Topbar Controls Container ----------------------------- */

  const controlsHost = document.createElement("flamingo-ext-controls");
  controlsHost.setAttribute("slot", "actions");
  const controlsShadow = controlsHost.attachShadow({ mode: "open" });
  const controlsStyle = document.createElement("style");
  controlsStyle.textContent = `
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
  controlsShadow.append(controlsStyle);

  /* ----------------------------- Sidebar & Popover Host Layer ----------------------------- */

  const hostEl = document.createElement("flamingo-ext-layer");
  hostEl.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147482995;display:block;";
  const hostShadow = hostEl.attachShadow({ mode: "open" });
  const hostStyle = document.createElement("style");
  hostStyle.textContent = `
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
  hostShadow.append(hostStyle);
  document.body.appendChild(hostEl);

  const statesById = new Map<string, MountedExtensionState>();

  function pushAppearanceToIframe(iframe: HTMLIFrameElement | null, sandboxBase: string): void {
    if (!iframe?.contentWindow) return;
    iframe.contentWindow.postMessage(
      { type: EXT_APPEARANCE_MESSAGE, sandboxBase, appearance: currentAppearance },
      "*",
    );
  }

  function focusPopoverFrame(popFrame: HTMLIFrameElement, sandboxBase: string): void {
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

  function createPopoverSlot(state: MountedExtensionState, entry: string, warm: boolean): PopoverSlot {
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
      pushAppearanceToIframe(popFrame, state.mount.sandboxBase);
      if (slot.active) {
        focusPopoverFrame(popFrame, state.mount.sandboxBase);
      }
    });
    shell.append(popFrame);
    hostShadow.append(shell);
    return slot;
  }

  function warmPopoverFor(state: MountedExtensionState): void {
    const popSurface = state.mount.manifest.surfaces.popover;
    if (!popSurface || state.warmPopover) return;
    state.warmPopover = createPopoverSlot(state, popSurface.entry, true);
  }

  function ensureSidebarLoaded(state: MountedExtensionState): void {
    if (state.sidebarLoaded || !state.mount.manifest.surfaces.sidebar) return;
    state.sidebarLoaded = true;
    const entry = state.mount.manifest.surfaces.sidebar.entry;
    if (state.sidebarFrame) {
      state.sidebarFrame.src = `${state.mount.sandboxBase}/${entry}`;
    }
  }

  function setSidebarOpen(extId: string, open: boolean): void {
    const state = statesById.get(extId);
    if (!state || !state.sidebarFrame) return;

    // Close any other currently open sidebar first
    if (open && activeSidebarExtId && activeSidebarExtId !== extId) {
      setSidebarOpen(activeSidebarExtId, false);
    }

    const shellDiv = state.sidebarFrame.parentElement;
    if (open) {
      ensureSidebarLoaded(state);
      activeSidebarExtId = extId;
      shellDiv?.classList.add("open");
      state.topbarBtn?.classList.add("active");
      controlsHost.setAttribute("data-sidebar-open", "1");
      const push = state.mount.manifest.surfaces.sidebar?.pushOnDesktop !== false;
      document.documentElement.style.setProperty(
        "--flamingo-ext-sidebar-width",
        push ? `${state.sidebarWidth}px` : "0px",
      );
    } else {
      if (activeSidebarExtId === extId) activeSidebarExtId = null;
      shellDiv?.classList.remove("open");
      state.topbarBtn?.classList.remove("active");
      if (!activeSidebarExtId) {
        controlsHost.removeAttribute("data-sidebar-open");
        document.documentElement.style.setProperty("--flamingo-ext-sidebar-width", "0px");
      }
    }

    for (const cb of [...state.sidebarListeners]) {
      cb(open).catch(() => state.sidebarListeners.delete(cb));
    }
  }

  function replayStateToPageBridge(state: MountedExtensionState): void {
    if (!pageBridge) return;
    const id = state.mount.id;
    if (state.selectionActions.length > 0) void pageBridge.setSelectionActions(id, state.selectionActions);
    if (state.visualActions.length > 0) void pageBridge.setVisualActions(id, state.visualActions);
    if (state.highlights.length > 0 || state.highlightDraft) {
      void pageBridge.setHighlights(id, state.highlights, state.highlightDraft);
    }
    if (state.markers.length > 0 || state.markerDraft) {
      void pageBridge.setMarkers(id, state.markers, state.markerDraft);
    }
    if (state.pendingScroll) {
      const target = state.pendingScroll;
      state.pendingScroll = null;
      setTimeout(() => {
        void pageBridge?.scrollTo(target.anchor, target.opts);
      }, 80);
    }
  }

  /* ----------------------------- Cap'n Web Page Bridge Callback Target ----------------------------- */

  class ShellBridgeCallbacks extends RpcTarget implements ShellBridgeCallbackApi {
    onSelectionAction(ownerId: string, event: PageAnchorTriggerEvent): void {
      const state = statesById.get(ownerId);
      if (!state) return;
      ensureSidebarLoaded(state);
      void state.onSelectionTrigger?.(event);
    }
    onVisualAction(ownerId: string, event: PageAnchorTriggerEvent): void {
      const state = statesById.get(ownerId);
      if (!state) return;
      ensureSidebarLoaded(state);
      void state.onVisualTrigger?.(event);
    }
    onHighlightClick(ownerId: string, itemId: string): void {
      const state = statesById.get(ownerId);
      if (!state) return;
      void state.onHighlightClick?.(itemId);
    }
    onMarkerClick(ownerId: string, markerId: string): void {
      const state = statesById.get(ownerId);
      if (!state) return;
      void state.onMarkerClick?.(markerId);
    }
    onMarkerHover(ownerId: string, markerId: string | null): void {
      const state = statesById.get(ownerId);
      if (!state) return;
      void state.onMarkerHover?.(markerId);
    }
    onDetachedChange(ownerId: string, detachedIds: string[]): void {
      const state = statesById.get(ownerId);
      if (!state) return;
      void state.onHighlightDetached?.(detachedIds);
      void state.onMarkerDetached?.(detachedIds);
    }
  }

  /* ----------------------------- Per-Extension Attenuated Cap'n Web Facets ----------------------------- */

  function requirePermission(state: MountedExtensionState, perm: ExtensionPermission): void {
    if (!state.permissions.has(perm)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Extension '${state.mount.id}' does not have '${perm}' permission.`,
      );
    }
  }

  class ExtensionUiFacet extends RpcTarget implements ExtensionUiApi {
    constructor(private readonly state: MountedExtensionState) {
      super();
    }

    async setBadge(count: number): Promise<void> {
      const badge = this.state.badgeEl;
      if (!badge) return;
      const n = Math.max(0, Math.floor(count));
      badge.textContent = String(n);
      badge.className = `badge${n === 0 ? " zero" : ""}`;
    }

    async openSidebar(): Promise<void> {
      setSidebarOpen(this.state.mount.id, true);
    }

    async closeSidebar(): Promise<void> {
      setSidebarOpen(this.state.mount.id, false);
    }

    async toggleSidebar(): Promise<void> {
      setSidebarOpen(this.state.mount.id, activeSidebarExtId !== this.state.mount.id);
    }

    async isSidebarOpen(): Promise<boolean> {
      return activeSidebarExtId === this.state.mount.id;
    }

    async onSidebarToggle(cb: (open: boolean) => void): Promise<SiteSubscription> {
      const dup = (cb as unknown as RpcStub<(open: boolean) => void>).dup();
      this.state.sidebarListeners.add(dup);
      return new Subscription(() => {
        this.state.sidebarListeners.delete(dup);
        dup[Symbol.dispose]();
      });
    }

    openPopover<TResult = unknown>(popOpts: ExtensionPopoverOpenOptions): Promise<TResult | null> {
      return guard(async () => {
        const popSurface = this.state.mount.manifest.surfaces.popover;
        const entry = popOpts.entry || popSurface?.entry;
        if (!entry) {
          throw new FlamingoError(
            "INVALID_QUERY",
            `Extension '${this.state.mount.id}' does not declare a popover surface.`,
          );
        }
        // Close any previous popover for this extension
        this.state.popover?.close(null);

        const width = popOpts.width ?? popSurface?.width ?? 324;
        const height = popOpts.height ?? popSurface?.height ?? 192;
        const frameRect = frame.getBoundingClientRect();
        const absX = frameRect.left + popOpts.x;
        const absY = frameRect.top + popOpts.y;
        const activeWidth =
          activeSidebarExtId && window.innerWidth >= 820
            ? statesById.get(activeSidebarExtId)?.sidebarWidth ?? 0
            : 0;
        const maxRight = window.innerWidth - activeWidth;
        const left = Math.max(12, Math.min(maxRight - width - 12, absX));
        const top = Math.max(52, Math.min(window.innerHeight - height - 16, absY));

        // Reuse the pre-warmed standby iframe when available for 0ms instant open!
        let slot: PopoverSlot;
        if (this.state.warmPopover && this.state.warmPopover.entry === entry) {
          slot = this.state.warmPopover;
          this.state.warmPopover = null;
          slot.active = true;
        } else {
          slot = createPopoverSlot(this.state, entry, false);
        }

        const backdrop = document.createElement("div");
        backdrop.className = "popover-backdrop";
        hostShadow.insertBefore(backdrop, slot.shell);

        slot.shell.style.left = `${left}px`;
        slot.shell.style.top = `${top}px`;
        slot.shell.style.width = `${width}px`;
        slot.shell.style.height = `${height}px`;
        slot.shell.classList.remove("warm");
        // Force style flush so the CSS opacity/transform fade-in transition always runs cleanly
        void slot.shell.offsetWidth;
        slot.shell.classList.add("open");

        pushAppearanceToIframe(slot.frame, this.state.mount.sandboxBase);
        slot.resolveState(popOpts.state ?? null);

        // Shift focus out of the page iframe straight into the popover input
        focusPopoverFrame(slot.frame, this.state.mount.sandboxBase);
        requestAnimationFrame(() => {
          if (slot.active) focusPopoverFrame(slot.frame, this.state.mount.sandboxBase);
        });
        setTimeout(() => {
          if (slot.active) focusPopoverFrame(slot.frame, this.state.mount.sandboxBase);
        }, 45);

        return await new Promise<TResult | null>((resolve) => {
          let closed = false;
          const onKeyDown = (ev: KeyboardEvent) => {
            if (ev.key === "Escape") close(null);
          };
          const close = (value: unknown) => {
            if (closed) return;
            closed = true;
            slot.active = false;
            window.removeEventListener("keydown", onKeyDown);
            backdrop.remove();
            slot.shell.classList.remove("open");
            slot.shell.remove();
            if (this.state.popover?.slot === slot) this.state.popover = null;
            resolve(value as TResult | null);
            // Quietly pre-warm the next standby popover in the background
            setTimeout(() => warmPopoverFor(this.state), 120);
          };
          slot.onDone = (v) => close(v);
          backdrop.addEventListener("click", () => close(null));
          window.addEventListener("keydown", onKeyDown);
          this.state.popover = { slot, close };
        });
      });
    }

    async closePopover(): Promise<void> {
      this.state.popover?.close(null);
    }
  }

  class ExtensionPageFacet extends RpcTarget implements ExtensionPageApi {
    constructor(private readonly state: MountedExtensionState) {
      super();
    }

    async route(): Promise<string> {
      return currentRoute;
    }

    async navigate(route: string): Promise<void> {
      requirePermission(this.state, "page:scroll");
      const normalized = route.startsWith("/") ? route : `/${route}`;
      frame.src = `${config.sandboxBase}${normalized}`;
    }

    async onRouteChange(cb: (route: string) => void): Promise<SiteSubscription> {
      const dup = (cb as unknown as RpcStub<(route: string) => void>).dup();
      this.state.routeListeners.add(dup);
      return new Subscription(() => {
        this.state.routeListeners.delete(dup);
        dup[Symbol.dispose]();
      });
    }

    async setSelectionActions(
      actions: PageSelectionActionSpec[],
      onTrigger: (event: PageAnchorTriggerEvent) => void,
    ): Promise<void> {
      return guard(async () => {
        requirePermission(this.state, "page:selection");
        this.state.onSelectionTrigger?.[Symbol.dispose]();
        this.state.onSelectionTrigger = (onTrigger as unknown as RpcStub<(e: PageAnchorTriggerEvent) => void>).dup();
        this.state.selectionActions = actions;
        await pageBridge?.setSelectionActions(this.state.mount.id, actions);
      });
    }

    async setVisualActions(
      actions: PageVisualActionSpec[],
      onTrigger: (event: PageAnchorTriggerEvent) => void,
    ): Promise<void> {
      return guard(async () => {
        requirePermission(this.state, "page:visual-pin");
        this.state.onVisualTrigger?.[Symbol.dispose]();
        this.state.onVisualTrigger = (onTrigger as unknown as RpcStub<(e: PageAnchorTriggerEvent) => void>).dup();
        this.state.visualActions = actions;
        await pageBridge?.setVisualActions(this.state.mount.id, actions);
      });
    }

    async setHighlights(
      items: PageHighlightRangeSpec[],
      hlOpts?: {
        draft?: PageTextAnchor | null;
        onClick?: (itemId: string) => void;
        onDetached?: (detachedIds: string[]) => void;
      },
    ): Promise<void> {
      return guard(async () => {
        requirePermission(this.state, "page:highlights");
        if (hlOpts?.onClick) {
          this.state.onHighlightClick?.[Symbol.dispose]();
          this.state.onHighlightClick = (hlOpts.onClick as unknown as RpcStub<(id: string) => void>).dup();
        }
        if (hlOpts?.onDetached) {
          this.state.onHighlightDetached?.[Symbol.dispose]();
          this.state.onHighlightDetached = (hlOpts.onDetached as unknown as RpcStub<(ids: string[]) => void>).dup();
        }
        this.state.highlights = items;
        this.state.highlightDraft = hlOpts?.draft ?? null;
        await pageBridge?.setHighlights(this.state.mount.id, items, this.state.highlightDraft);
      });
    }

    async setMarkers(
      markers: PageMarkerSpec[],
      mOpts?: {
        draft?: PagePointAnchor | null;
        onClick?: (markerId: string) => void;
        onHover?: (markerId: string | null) => void;
        onDetached?: (detachedIds: string[]) => void;
      },
    ): Promise<void> {
      return guard(async () => {
        requirePermission(this.state, "page:markers");
        if (mOpts?.onClick) {
          this.state.onMarkerClick?.[Symbol.dispose]();
          this.state.onMarkerClick = (mOpts.onClick as unknown as RpcStub<(id: string) => void>).dup();
        }
        if (mOpts?.onHover) {
          this.state.onMarkerHover?.[Symbol.dispose]();
          this.state.onMarkerHover = (mOpts.onHover as unknown as RpcStub<(id: string | null) => void>).dup();
        }
        if (mOpts?.onDetached) {
          this.state.onMarkerDetached?.[Symbol.dispose]();
          this.state.onMarkerDetached = (mOpts.onDetached as unknown as RpcStub<(ids: string[]) => void>).dup();
        }
        this.state.markers = markers;
        this.state.markerDraft = mOpts?.draft ?? null;
        await pageBridge?.setMarkers(this.state.mount.id, markers, this.state.markerDraft);
      });
    }

    async scrollTo(anchor: PageAnchor, scrollOpts?: { pulse?: boolean; itemId?: string }): Promise<void> {
      return guard(async () => {
        requirePermission(this.state, "page:scroll");
        if (pageBridge) {
          await pageBridge.scrollTo(anchor, scrollOpts);
        } else {
          this.state.pendingScroll = { anchor, opts: scrollOpts };
        }
      });
    }
  }

  class ExtensionCacheFacet extends RpcTarget implements ExtensionCacheApi {
    readonly #store: ScopedShellCache;
    constructor(extensionId: string) {
      super();
      this.#store = createScopedShellCache(
        config.orgId,
        config.databaseId,
        config.viewer.uid,
        `ext:${extensionId}`,
      );
    }
    get(key: string): Promise<string | null> {
      return this.#store.get(key);
    }
    set(key: string, value: string): Promise<void> {
      return this.#store.set(key, value);
    }
    delete(key: string): Promise<void> {
      return this.#store.delete(key);
    }
    clear(): Promise<void> {
      return this.#store.clear();
    }
  }

  class ExtensionHostTarget extends RpcTarget implements ExtensionHostApi {
    readonly #subscriptions = new Set<() => void>();
    readonly #ui: ExtensionUiFacet;
    readonly #page: ExtensionPageFacet;
    readonly #cache: ExtensionCacheFacet;

    constructor(private readonly state: MountedExtensionState) {
      super();
      this.#ui = new ExtensionUiFacet(state);
      this.#page = new ExtensionPageFacet(state);
      this.#cache = new ExtensionCacheFacet(state.mount.id);
    }

    async info(): Promise<ExtensionInfo> {
      return {
        extensionId: this.state.mount.id,
        namespace: this.state.mount.namespace,
        orgId: config.orgId,
        databaseId: config.databaseId,
        databaseName: config.databaseName,
        siteBase: config.siteBase,
        permissions: [...this.state.permissions],
        viewer: this.state.permissions.has("viewer:identity")
          ? {
              ...config.viewer,
              handle: config.viewerHandle ?? null,
              isOwner: Boolean(config.viewerIsOwner),
            }
          : null,
      };
    }

    database(): ExtensionDatabaseRpcApi {
      // Forwarded to the server's attenuated `extension()` capability (enforces ext:<id> isolation & stamps token.flamingo.extension).
      return serverRoot().extension({
        orgId: config.orgId,
        databaseId: config.databaseId,
        extensionId: this.state.mount.id,
      }) as unknown as ExtensionDatabaseRpcApi;
    }

    async subscribe(
      request: LiveQuerySubscribeFrame,
      onFrame: (frame: LiveQueryServerFrame) => void,
    ): Promise<SiteSubscription> {
      return guard(async () => {
        const extId = extensionIdFromPath(request.collection);
        if (extId === this.state.mount.id) {
          requirePermission(this.state, "db:namespace");
        } else if (extId === null) {
          requirePermission(this.state, "db:read");
        } else {
          throw new FlamingoError(
            "FORBIDDEN_SCOPE",
            `Extension '${this.state.mount.id}' cannot subscribe to '${request.collection}'.`,
          );
        }
        const callback = (onFrame as unknown as RpcStub<(f: LiveQueryServerFrame) => void>).dup();
        const unsubscribe = http.subscribe({ ...request, op: "subscribe" }, (f) => {
          callback(f).catch(() => close());
        });
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          this.#subscriptions.delete(close);
          unsubscribe();
          callback[Symbol.dispose]();
        };
        this.#subscriptions.add(close);
        return new Subscription(close);
      });
    }

    async presence(): Promise<PresenceViewer[]> {
      return guard(async () => {
        requirePermission(this.state, "presence:read");
        return presenceViewers;
      });
    }

    async onPresenceChange(cb: (viewers: PresenceViewer[]) => void): Promise<SiteSubscription> {
      return guard(async () => {
        requirePermission(this.state, "presence:read");
        const dup = (cb as unknown as RpcStub<(v: PresenceViewer[]) => void>).dup();
        this.state.presenceListeners.add(dup);
        return new Subscription(() => {
          this.state.presenceListeners.delete(dup);
          dup[Symbol.dispose]();
        });
      });
    }

    ui(): ExtensionUiApi {
      return this.#ui;
    }

    page(): ExtensionPageApi {
      return this.#page;
    }

    cache(): ExtensionCacheApi {
      return this.#cache;
    }
  }

  class ExtensionPopoverHostTarget extends RpcTarget implements ExtensionPopoverHostApi {
    constructor(private readonly slot: PopoverSlot) {
      super();
    }
    state(): Promise<unknown> {
      return this.slot.statePromise;
    }
    async submit(result: unknown): Promise<void> {
      this.slot.onDone(result);
    }
    async cancel(): Promise<void> {
      this.slot.onDone(null);
    }
  }

  /* ----------------------------- Mount Declared Extension Surfaces ----------------------------- */

  for (const mount of mounts) {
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
        setSidebarOpen(mount.id, activeSidebarExtId !== mount.id);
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
      sidebarFrame.addEventListener("load", () => pushAppearanceToIframe(sidebarFrame, mount.sandboxBase));
      shellDiv.append(sidebarFrame);
      hostShadow.append(shellDiv);
    }

    const state: MountedExtensionState = {
      mount,
      permissions: new Set(manifest.permissions),
      sidebarFrame,
      sidebarLoaded: false,
      sidebarWidth,
      topbarBtn,
      badgeEl,
      sidebarListeners: new Set(),
      routeListeners: new Set(),
      presenceListeners: new Set(),
      selectionActions: [],
      onSelectionTrigger: null,
      visualActions: [],
      onVisualTrigger: null,
      highlights: [],
      highlightDraft: null,
      onHighlightClick: null,
      onHighlightDetached: null,
      markers: [],
      markerDraft: null,
      onMarkerClick: null,
      onMarkerHover: null,
      onMarkerDetached: null,
      pendingScroll: null,
      warmPopover: null,
      popover: null,
    };
    statesById.set(mount.id, state);

    if (manifest.surfaces.sidebar?.eager) {
      ensureSidebarLoaded(state);
    }
    if (manifest.surfaces.popover) {
      setTimeout(() => warmPopoverFor(state), 180);
    }
  }

  if (mounts.some((m) => m.manifest.surfaces.topbar)) {
    const chromeHost = document.querySelector("flamingo-chrome");
    if (chromeHost) {
      controlsHost.removeAttribute("data-floating");
      chromeHost.appendChild(controlsHost);
    } else {
      controlsHost.setAttribute("data-floating", "1");
      document.body.appendChild(controlsHost);
    }
  }

  window.addEventListener("flamingo:presence", ((ev: CustomEvent<{ viewers?: PresenceViewer[] }>) => {
    if (!Array.isArray(ev.detail?.viewers)) return;
    presenceViewers = ev.detail.viewers;
    for (const state of statesById.values()) {
      for (const cb of [...state.presenceListeners]) {
        cb(presenceViewers).catch(() => state.presenceListeners.delete(cb));
      }
    }
  }) as EventListener);

  return {
    connectPageBridge(port: MessagePort): RpcStub<PageBridgeRpcApi> {
      pageBridgePort?.close();
      pageBridgePort = port;
      pageBridge = newMessagePortRpcSession<PageBridgeRpcApi>(port, new ShellBridgeCallbacks());
      for (const state of statesById.values()) {
        replayStateToPageBridge(state);
      }
      return pageBridge;
    },

    handleWindowMessage(event: MessageEvent): boolean {
      const msg = event.data as { type?: unknown; sandboxBase?: unknown } | null;
      if (!msg || typeof msg.type !== "string" || typeof msg.sandboxBase !== "string") return false;

      if (msg.type === EXT_CONNECT_MESSAGE && event.ports[0]) {
        for (const state of statesById.values()) {
          if (
            state.sidebarFrame?.contentWindow === event.source &&
            state.mount.sandboxBase === msg.sandboxBase
          ) {
            newMessagePortRpcSession(event.ports[0], new ExtensionHostTarget(state));
            return true;
          }
        }
      } else if (msg.type === EXT_POPOVER_CONNECT_MESSAGE && event.ports[0]) {
        for (const state of statesById.values()) {
          if (state.mount.sandboxBase !== msg.sandboxBase) continue;
          const slot =
            state.popover?.slot.frame.contentWindow === event.source
              ? state.popover.slot
              : state.warmPopover?.frame.contentWindow === event.source
                ? state.warmPopover
                : null;
          if (slot) {
            newMessagePortRpcSession(event.ports[0], new ExtensionPopoverHostTarget(slot));
            if (slot.active) {
              focusPopoverFrame(slot.frame, state.mount.sandboxBase);
            }
            return true;
          }
        }
      }
      return false;
    },

    routeChanged(route: string): void {
      currentRoute = route;
      for (const state of statesById.values()) {
        for (const cb of [...state.routeListeners]) {
          cb(route).catch(() => state.routeListeners.delete(cb));
        }
      }
    },

    setAppearance(appearance: ThemeAppearance): void {
      currentAppearance = appearance;
      for (const state of statesById.values()) {
        pushAppearanceToIframe(state.sidebarFrame, state.mount.sandboxBase);
        if (state.popover) pushAppearanceToIframe(state.popover.slot.frame, state.mount.sandboxBase);
        if (state.warmPopover) pushAppearanceToIframe(state.warmPopover.frame, state.mount.sandboxBase);
      }
    },

    pageUnloaded(): void {
      pageBridgePort?.close();
      pageBridgePort = null;
      pageBridge = null;
    },
  };
}
