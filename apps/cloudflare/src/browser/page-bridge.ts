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

import { newMessagePortRpcSession } from "capnweb";
import {
  sandboxBaseOf,
  SITE_PAGE_BRIDGE_CONNECT_MESSAGE,
  type PageBridgeListenerApi,
} from "@flamingo/protocol";
import { attachPageBridgeListeners } from "./page-bridge/interactions.ts";
import { PageBridgeTarget } from "./page-bridge/rpc-target.ts";
import { createPageBridgeDom } from "./page-bridge/styles.ts";
import type { PageBridgeState, ShellBridgeCallbackApi } from "./page-bridge/types.ts";

(() => {
  if (window.top === window) return;
  const sandboxBase = sandboxBaseOf(location.pathname);
  if (!sandboxBase) return;
  const shellOrigin = new URL(location.href).origin;

  const mount = () => {
    if (!document.body || document.querySelector("flamingo-page-bridge")) return;

    const dom = createPageBridgeDom();
    const state: PageBridgeState = {
      dom,
      selectionActionsByOwner: new Map(),
      visualActionsByOwner: new Map(),
      highlightsByOwner: new Map(),
      markersByOwner: new Map(),
      resolvedRanges: new Map(),
      lastDetachedByOwner: new Map(),
      hoveredDiagram: null,
      activeVisualTarget: null,
      hoveringVisualBar: false,
      hideHoverTimer: null,
      pendingRange: null,
      selectionFrame: 0,
      raf: null,
      shellCallbacks: null,
    };

    attachPageBridgeListeners(state);

    // Open a dedicated Cap'n Web MessageChannel to the Shell:
    //  - Page Bridge serves `PageBridgeTarget`
    //  - Shell serves `ShellBridgeCallbackApi` on the remote end
    const channel = new MessageChannel();
    state.shellCallbacks = newMessagePortRpcSession<ShellBridgeCallbackApi>(
      channel.port1,
      new PageBridgeTarget(state, sandboxBase),
    );
    parent.postMessage({ type: SITE_PAGE_BRIDGE_CONNECT_MESSAGE, sandboxBase }, shellOrigin, [channel.port2]);
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount, { once: true });
  } else {
    mount();
  }
})();

export type { PageBridgeListenerApi, ShellBridgeCallbackApi };
