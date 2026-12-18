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

import { newMessagePortRpcSession, type RpcStub } from "capnweb";
import type { HttpTransport } from "@flamingo/client";
import {
  EXT_CONNECT_MESSAGE,
  EXT_POPOVER_CONNECT_MESSAGE,
  type FlamingoRpcRootApi,
  type PageBridgeRpcApi,
  type PresenceViewer,
  type ThemeAppearance,
} from "@flamingo/protocol";
import type { ShellConfig } from "../sites/shell-config.ts";
import {
  attachControlsHost,
  createControlsHost,
  createHostLayer,
  ensureSidebarLoaded,
  focusPopoverFrame,
  mountExtensionSurfacesDom,
  pushAppearanceToIframe,
  warmPopoverFor,
} from "./extensions-host/chrome-ui.ts";
import {
  replayStateToPageBridge,
  ShellBridgeCallbacks,
} from "./extensions-host/page-bridge-sync.ts";
import {
  ExtensionHostTarget,
  ExtensionPopoverHostTarget,
} from "./extensions-host/rpc-targets.ts";
import type { ExtensionsHostRuntime, MountedExtensionState } from "./extensions-host/types.ts";

export interface ExtensionsHostHandle {
  connectPageBridge(port: MessagePort): RpcStub<PageBridgeRpcApi>;
  handleWindowMessage(event: MessageEvent): boolean;
  routeChanged(route: string): void;
  setAppearance(appearance: ThemeAppearance): void;
  pageUnloaded(): void;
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

  function currentRouteFromLocation(): string {
    const pathname = location.pathname || "/";
    if (pathname.startsWith(config.siteBase)) {
      const rest = pathname.slice(config.siteBase.length);
      return rest.startsWith("/") ? rest : `/${rest}`;
    }
    return "/";
  }

  let currentRoute = currentRouteFromLocation();
  let currentAppearance: ThemeAppearance = opts.initialAppearance;
  let presenceViewers: PresenceViewer[] = [];
  let activeSidebarExtId: string | null = null;
  let pageBridge: RpcStub<PageBridgeRpcApi> | null = null;
  let pageBridgePort: MessagePort | null = null;

  const { controlsHost, controlsShadow } = createControlsHost();
  const { hostShadow } = createHostLayer();
  const statesById = new Map<string, MountedExtensionState>();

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

  const runtime: ExtensionsHostRuntime = {
    config,
    frame,
    http,
    serverRoot,
    hostShadow,
    statesById,
    getCurrentRoute: () => currentRoute,
    getCurrentAppearance: () => currentAppearance,
    getPresenceViewers: () => presenceViewers,
    getActiveSidebarExtId: () => activeSidebarExtId,
    getPageBridge: () => pageBridge,
    setSidebarOpen,
    ensureSidebarLoaded,
  };

  for (const mount of mounts) {
    const { topbarBtn, badgeEl, sidebarFrame, sidebarWidth } = mountExtensionSurfacesDom({
      mount,
      controlsShadow,
      hostShadow,
      onToggleSidebar: (extId) => setSidebarOpen(extId, activeSidebarExtId !== extId),
      getAppearance: () => currentAppearance,
    });

    const state: MountedExtensionState = {
      mount,
      permissions: new Set(mount.manifest.permissions),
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

    if (mount.manifest.surfaces.sidebar?.eager) {
      ensureSidebarLoaded(state);
    }
    if (mount.manifest.surfaces.popover) {
      setTimeout(() => warmPopoverFor(state, hostShadow, () => currentAppearance), 180);
    }
  }

  attachControlsHost(controlsHost, mounts);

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
      pageBridge = newMessagePortRpcSession<PageBridgeRpcApi>(
        port,
        new ShellBridgeCallbacks(statesById, ensureSidebarLoaded),
      );
      for (const state of statesById.values()) {
        replayStateToPageBridge(() => pageBridge, state);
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
            newMessagePortRpcSession(event.ports[0], new ExtensionHostTarget(state, runtime));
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
        pushAppearanceToIframe(state.sidebarFrame, state.mount.sandboxBase, currentAppearance);
        if (state.popover) {
          pushAppearanceToIframe(state.popover.slot.frame, state.mount.sandboxBase, currentAppearance);
        }
        if (state.warmPopover) {
          pushAppearanceToIframe(state.warmPopover.frame, state.mount.sandboxBase, currentAppearance);
        }
      }
    },

    pageUnloaded(): void {
      pageBridgePort?.close();
      pageBridgePort = null;
      pageBridge = null;
    },
  };
}
