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
  type EmbedHostInfo,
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
import { isReservedShellHash, type ShellHistoryHandle } from "../shell-history.ts";
import type { ShellAppearanceController } from "./appearance.ts";
import type { ShellCollabHandle } from "./collab.ts";
import { connectShellPageBridge } from "./page-bridge-hub.ts";
import type { PageLogBuffer } from "./page-logs.ts";
import type { SiteBridge } from "./site-bridge.ts";

type SharedViewHandle = ReturnType<typeof shareView>;

/** What the shell of a page inside another app does with its frame (see `../embed/page.ts`). */
export interface EmbeddedFrame {
  /** Told to each document before its first script. */
  hostInfo(): EmbedHostInfo;
  /** A document is there: its bootstrap ran, or (not an HTML page) it loaded. */
  pageShown(): void;
  pageGone(): void;
  /** A message only the app around the page has a use for. */
  pageMessage(message: Record<string, unknown>): void;
  sandboxExpired(): void;
}

export interface FrameBridgeOptions {
  initialFrame: HTMLIFrameElement;
  config: ShellConfig;
  appearance: Pick<ShellAppearanceController, "pushToFrame">;
  pageLogs: PageLogBuffer;
  chrome: ChromeHandle | null;
  comments: CommentsHandle | null;
  collab?: ShellCollabHandle | null;
  getSharedView: () => SharedViewHandle | null;
  createSiteBridge: () => SiteBridge;
  /** Set in another app's page. */
  embed?: EmbeddedFrame;
}

export interface FrameBridge {
  getFrame(): HTMLIFrameElement;
  getPageBridge(): RpcStub<PageBridgeRpcApi> | null;
  loadPageBridge(): void;
  replaceFrame(sandboxUrl: string, initialPageState: unknown): void;
  mountInitialFrame(sandboxUrl: string, initialPageState: unknown): void;
  attachMessageListener(shellHistory: ShellHistoryHandle): void;
  /** Take the frame away, with everything its page had open. */
  dispose(): void;
}

export function createFrameBridge(opts: FrameBridgeOptions): FrameBridge {
  const { config, appearance, pageLogs, chrome, comments, collab, getSharedView, createSiteBridge, embed } = opts;
  let frame = opts.initialFrame;
  const frameTitle = frame.title;
  const frameAllow = frame.getAttribute("allow");
  const frameClassName = frame.className;

  /** Bridges of the document currently in the frame (it may connect more than once). */
  let bridges: Array<{ bridge: SiteBridge; port: MessagePort }> = [];
  let pageBridge: RpcStub<PageBridgeRpcApi> | null = null;
  let pageBridgePort: MessagePort | null = null;
  let frameReady = false;
  const listening = new AbortController();

  function loadPageBridge(): void {
    if (getSharedView()?.active || collab?.needsPageBridge()) {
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
    pageBridgePort?.close();
    pageBridgePort = null;
    pageBridge = null;
    getSharedView()?.connect(null);
    comments?.pageUnloaded();
    collab?.pageUnloaded();
    embed?.pageGone();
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
    nextFrame.name = encodeInitFrameName(initialPageState, embed?.hostInfo());
    nextFrame.addEventListener("load", () => {
      appearance.pushToFrame();
      embed?.pageShown();
    });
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
          embed?.pageShown();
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
            pageBridgePort?.close();
            pageBridgePort = event.ports[0];
            pageBridge = connectShellPageBridge(pageBridgePort, {
              comments: comments?.callbacks ?? null,
              collab: collab?.callbacks ?? null,
            });
            comments?.attachPageBridge(pageBridge);
            collab?.attachPageBridge(pageBridge);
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
          if (embed) embed.sandboxExpired();
          else if (!frameReady) {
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
        default:
          embed?.pageMessage(message as Record<string, unknown>);
      }
    }, { signal: listening.signal });
  }

  function dispose(): void {
    listening.abort();
    teardownPage();
    frame.remove();
  }

  return {
    getFrame: () => frame,
    getPageBridge: () => pageBridge,
    loadPageBridge,
    replaceFrame,
    mountInitialFrame,
    attachMessageListener,
    dispose,
  };
}
