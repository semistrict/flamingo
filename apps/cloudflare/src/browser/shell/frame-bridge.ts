import { newMessagePortRpcSession, type RpcStub } from "capnweb";
import {
  encodeInitFrameName,
  SITE_CONNECT_MESSAGE,
  SITE_HISTORY_GO_MESSAGE,
  SITE_LOAD_BRIDGE_MESSAGE,
  SITE_LOCATION_MESSAGE,
  SITE_LOG_MESSAGE,
  SITE_NAVIGATE_MESSAGE,
  SITE_OPEN_LINK_MESSAGE,
  SITE_PAGE_BRIDGE_CONNECT_MESSAGE,
  SITE_READY_MESSAGE,
  SITE_SCROLL_MESSAGE,
  SITE_UNLOAD_MESSAGE,
  type PageBridgeRpcApi,
} from "@flamingo/protocol";
import {
  SANDBOX_EXPIRED_MESSAGE,
  SITE_FRAME_ELEMENT_ID,
  SITE_SANDBOX_FLAGS,
  type ShellConfig,
} from "../../sites/shell-config.ts";
import type { ChromeHandle } from "../chrome.ts";
import type { CommentsHandle } from "../comments/index.ts";
import { promptOpenLink } from "../link-prompt.ts";
import type { shareView } from "../shared-view.ts";
import { dismissAccessModal } from "../shell-access-modal.ts";
import { isReservedShellHash, type createShellHistory } from "../shell-history.ts";
import type { ShellAppearanceController } from "./appearance.ts";
import type { PageLogBuffer } from "./page-logs.ts";
import type { SiteBridge } from "./site-bridge.ts";

type SharedViewHandle = ReturnType<typeof shareView>;
type ShellHistoryHandle = ReturnType<typeof createShellHistory>;

export interface FrameBridgeOptions {
  initialFrame: HTMLIFrameElement;
  config: ShellConfig;
  appearance: ShellAppearanceController;
  pageLogs: PageLogBuffer;
  chrome: ChromeHandle | null;
  comments: CommentsHandle | null;
  getSharedView: () => SharedViewHandle | null;
  createSiteBridge: () => SiteBridge;
}

export interface FrameBridge {
  getFrame(): HTMLIFrameElement;
  getPageBridge(): RpcStub<PageBridgeRpcApi> | null;
  loadPageBridge(): void;
  replaceFrame(sandboxUrl: string, initialPageState: unknown): void;
  mountInitialFrame(sandboxUrl: string, initialPageState: unknown): void;
  attachMessageListener(shellHistory: ShellHistoryHandle): void;
}

export function createFrameBridge(opts: FrameBridgeOptions): FrameBridge {
  const { config, appearance, pageLogs, chrome, comments, getSharedView, createSiteBridge } = opts;
  let frame = opts.initialFrame;
  const frameTitle = frame.title;
  const frameAllow = frame.getAttribute("allow");
  const frameClassName = frame.className;

  /** Bridges of the document currently in the frame (it may connect more than once). */
  let bridges: Array<{ bridge: SiteBridge; port: MessagePort }> = [];
  let pageBridge: RpcStub<PageBridgeRpcApi> | null = null;
  let frameReady = false;

  function loadPageBridge(): void {
    if (getSharedView()?.active) {
      frame.contentWindow?.postMessage(
        { type: SITE_LOAD_BRIDGE_MESSAGE, sandboxBase: config.sandboxBase },
        "*",
      );
    }
  }

  /**
   * Serve a bridge on the port the page sent with its request: replies can only reach that
   * document. The request was checked to come from our frame and from a document under this
   * site's sandbox token.
   */
  function connectPage(port: MessagePort): void {
    const bridge = createSiteBridge();
    newMessagePortRpcSession(port, bridge);
    bridges.push({ bridge, port });
  }

  function teardownPage(): void {
    pageLogs.flush();
    dismissAccessModal();
    chrome?.setPinned("access-modal", false);
    chrome?.setCollapsed(false);
    for (const { bridge, port } of bridges) bridge.shutdown(port);
    bridges = [];
    pageBridge = null;
    getSharedView()?.connect(null);
    comments?.pageUnloaded();
  }

  /**
   * Uniform factory for both the initial sandbox iframe and every swapped cross-document frame,
   * passing initial `history.state` synchronously via `iframe.name` before setting `src`.
   */
  function createSiteFrame(sandboxUrl: string, initialPageState: unknown): HTMLIFrameElement {
    const nextFrame = document.createElement("iframe");
    nextFrame.id = SITE_FRAME_ELEMENT_ID;
    nextFrame.title = frameTitle;
    nextFrame.setAttribute("sandbox", SITE_SANDBOX_FLAGS);
    if (frameAllow) nextFrame.setAttribute("allow", frameAllow);
    if (frameClassName) nextFrame.className = frameClassName;
    nextFrame.name = encodeInitFrameName(initialPageState);
    nextFrame.addEventListener("load", () => appearance.pushToFrame());
    nextFrame.src = sandboxUrl;
    return nextFrame;
  }

  /**
   * Swap the sandbox iframe with a fresh element so multi-page navigations and cross-document
   * Back/Forward never pollute the browser's joint session history.
   */
  function replaceFrame(sandboxUrl: string, initialPageState: unknown): void {
    teardownPage();
    frameReady = false;
    const oldFrame = frame;
    const nextFrame = createSiteFrame(sandboxUrl, initialPageState);
    oldFrame.replaceWith(nextFrame);
    frame = nextFrame;
  }

  function mountInitialFrame(sandboxUrl: string, initialPageState: unknown): void {
    const nextFrame = createSiteFrame(sandboxUrl, initialPageState);
    frame.replaceWith(nextFrame);
    frame = nextFrame;
  }

  function attachMessageListener(shellHistory: ShellHistoryHandle): void {
    window.addEventListener("message", (event) => {
      if (event.source !== frame.contentWindow || !frame.contentWindow) return;
      const message = event.data as {
        type?: unknown;
        sandboxBase?: unknown;
        url?: unknown;
        delta?: unknown;
        collapsed?: unknown;
      } | null;
      // Only documents of this site (served under its sandbox token) talk to this shell: a document
      // that replaced it in the frame (another site, another token) gets no bridge.
      if (message?.sandboxBase !== config.sandboxBase) return;
      switch (message.type) {
        case SITE_READY_MESSAGE:
          frameReady = true;
          chrome?.setPinned("shared-view", Boolean(getSharedView()?.active));
          chrome?.setCollapsed(false);
          loadPageBridge();
          appearance.pushToFrame();
          shellHistory.handleFrameReady();
          break;
        case SITE_SCROLL_MESSAGE: {
          const requestedCollapsed = Boolean(message.collapsed);
          chrome?.setPinned("shared-view", Boolean(getSharedView()?.active));
          chrome?.setCollapsed(requestedCollapsed);
          if (requestedCollapsed && chrome && !chrome.isCollapsed() && frame.contentWindow) {
            frame.contentWindow.postMessage(
              { type: SITE_SCROLL_MESSAGE, sandboxBase: config.sandboxBase, collapsed: false },
              "*",
            );
          }
          break;
        }
        case SITE_CONNECT_MESSAGE:
          if (event.ports[0]) connectPage(event.ports[0]);
          break;
        case SITE_PAGE_BRIDGE_CONNECT_MESSAGE:
          if (event.ports[0]) {
            pageBridge =
              comments?.connectPageBridge(event.ports[0]) ??
              newMessagePortRpcSession<PageBridgeRpcApi>(event.ports[0]);
            getSharedView()?.connect(pageBridge);
          }
          break;
        case SITE_LOG_MESSAGE:
          pageLogs.add((message as { entry?: unknown }).entry);
          break;
        case SITE_UNLOAD_MESSAGE:
          teardownPage();
          break;
        case SITE_LOCATION_MESSAGE:
          shellHistory.handleLocationMessage(message as Parameters<typeof shellHistory.handleLocationMessage>[0]);
          break;
        case SITE_NAVIGATE_MESSAGE:
          shellHistory.handleNavigateMessage(message as Parameters<typeof shellHistory.handleNavigateMessage>[0]);
          break;
        case SITE_HISTORY_GO_MESSAGE:
          shellHistory.handleHistoryGoMessage(message.delta);
          break;
        case SANDBOX_EXPIRED_MESSAGE:
          if (!frameReady) {
            if (isReservedShellHash(location.hash)) {
              try {
                const cleanUrl = new URL(location.href);
                cleanUrl.hash = "";
                history.replaceState(history.state, "", cleanUrl);
              } catch {
                // Ignore history restrictions before reload.
              }
            }
            location.reload();
          }
          break;
        case SITE_OPEN_LINK_MESSAGE:
          if (typeof message.url === "string") promptOpenLink(message.url);
          break;
      }
    });
  }

  return {
    getFrame: () => frame,
    getPageBridge: () => pageBridge,
    loadPageBridge,
    replaceFrame,
    mountInitialFrame,
    attachMessageListener,
  };
}
