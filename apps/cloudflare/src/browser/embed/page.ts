import { HttpTransport } from "@flamingo/client";
import {
  EMBED_PARAMETER,
  SITE_HOST_MESSAGE,
  SITE_SUGGEST_PROMPT_MESSAGE,
  SITE_TOOL_RESULT_MESSAGE,
  SITE_TOOLS_MESSAGE,
  type ApiAccessRequestOptions,
  type LiveQueryServerFrame,
  type PageApiStatus,
  type SiteHostMessage,
} from "@flamingo/protocol";
import { SITE_FRAME_ELEMENT_ID, type ShellConfig } from "../../sites/shell-config.ts";
import type { OpenedEmbed } from "../../embed/wire.ts";
import { createScopedShellCache } from "../cache.ts";
import { openAccessModal } from "../shell-access-modal.ts";
import { stripReservedShellHash, type ShellRoute } from "../shell-history.ts";
import { embedAccess } from "../shell/access.ts";
import { ApiConnections } from "../shell/api-connections.ts";
import { createFrameBridge, type FrameBridge } from "../shell/frame-bridge.ts";
import { PageLogBuffer } from "../shell/page-logs.ts";
import { SiteBridge, type ServerConnection } from "../shell/site-bridge.ts";
import type { HostChannel } from "./host-channel.ts";
import { EmbedHistory } from "./history.ts";
import type { ToolRelay } from "./tool-relay.ts";

/** A push writes a site's files one by one: reload once they stop changing, or after the longest wait. */
const PAGES_QUIET_MS = 750;
const PAGES_LONGEST_WAIT_MS = 5_000;

export interface EmbeddedPageDeps {
  opened: OpenedEmbed;
  /** Whose page this is, for as long as it is open. */
  credential: string;
  channel: HostChannel;
  server: ServerConnection;
  tools: ToolRelay;
  onShown(): void;
  /** What the page is made of changed: open it again, and `reload`. */
  onOutdated(): void;
  /** The address of its frame ran out: the same. */
  onExpired(): void;
  /** A live query was refused: the viewer may no longer be allowed here. */
  onRefused(): void;
  onSuggestPrompt(text: unknown, label: unknown): void;
}

/** The page's own query: without the parameter that asked for its embed. */
function pageSearch(search: string): string {
  const own = search.replace(/^\?/, "").split("&").filter((pair) => pair && pair.split("=")[0] !== EMBED_PARAMETER);
  return own.length > 0 ? `?${own.join("&")}` : "";
}

function embedAddress(siteBase: string, { path, search, hash }: ShellRoute): string {
  return `${siteBase}${path}${search ? `${search}&` : "?"}${EMBED_PARAMETER}=1${hash}`;
}

/** An open page: its sandboxed frame, and Flamingo's side of it, acting as the viewer. */
export class EmbeddedPage {
  readonly credential: string;
  readonly #deps: EmbeddedPageDeps;
  /** Its `sandboxBase` changes with each {@link reload}. */
  readonly #config: ShellConfig;
  readonly #http: HttpTransport;
  readonly #frame: FrameBridge;
  readonly #history: EmbedHistory;
  readonly #flushLogs: () => void;
  #unfollowPages: (() => void) | null = null;
  #quiet: ReturnType<typeof setTimeout> | undefined;
  #changedAt: number | null = null;

  constructor(deps: EmbeddedPageDeps) {
    this.#deps = deps;
    this.credential = deps.credential;
    this.#config = deps.opened.config;
    const config = this.#config;
    const { channel, server, tools } = deps;
    const access = embedAccess(config, deps.credential);
    const isSharedViewActive = () => false;
    this.#http = new HttpTransport({
      url: location.origin,
      orgId: config.orgId,
      databaseId: config.databaseId,
      mode: "embed",
      getToken: () => deps.credential,
    });
    const apis = new ApiConnections({ config, access, isSharedViewActive });
    const requestApiAccess = async (apiId: string, options?: ApiAccessRequestOptions): Promise<PageApiStatus> => {
      apis.assertMayChange(apiId, "connecting");
      return await openAccessModal({
        access,
        apiBase: config.apiBase,
        databaseName: config.databaseName,
        apiId,
        options,
        appearance: channel.info.appearance,
        connect: (signal) => apis.connect(apiId, signal),
      });
    };
    const shellCache = createScopedShellCache(
      config.orgId,
      config.databaseId,
      config.cachePartition ?? config.viewer.uid,
    );
    const pageLogs = new PageLogBuffer(access);
    this.#flushLogs = () => pageLogs.flush();
    addEventListener("pagehide", this.#flushLogs);

    this.#frame = createFrameBridge({
      initialFrame: emptyFrame(deps.opened.title ?? config.databaseName),
      config,
      appearance: { pushToFrame: () => this.pushInfo() },
      pageLogs,
      chrome: null,
      comments: null,
      getSharedView: () => null,
      createSiteBridge: () =>
        new SiteBridge({ config, access, http: this.#http, server, shellCache, isSharedViewActive, apis, requestApiAccess }),
      embed: {
        hostInfo: () => channel.info,
        pageShown: () => {
          tools.pageShown();
          deps.onShown();
        },
        pageGone: () => tools.pageGone(),
        sandboxExpired: () => deps.onExpired(),
        pageMessage: (message) => {
          if (message.type === SITE_TOOLS_MESSAGE) tools.setTools(message.tools);
          else if (message.type === SITE_TOOL_RESULT_MESSAGE) tools.setResult(message);
          else if (message.type === SITE_SUGGEST_PROMPT_MESSAGE) deps.onSuggestPrompt(message.text, message.label);
        },
      },
    });
    this.#history = new EmbedHistory({
      siteBase: config.siteBase,
      initial: {
        path: `/${deps.opened.route}`,
        search: pageSearch(location.search),
        hash: stripReservedShellHash(location.hash),
      },
      postToPage: (message) => this.postToPage(message),
      load: (route, pageState) => this.#frame.replaceFrame(this.#sandboxUrl(route), pageState),
      // A reload of the panel comes back to where the page was.
      onRouteChanged: (route) => history.replaceState(null, "", embedAddress(config.siteBase, route)),
    });
    this.#frame.mountInitialFrame(this.#sandboxUrl(this.#history.route), null);
    this.#frame.attachMessageListener(this.#history);
    this.followPages();
  }

  /** The page's address outside the app. */
  addressIn(orgId: string, databaseId: string): string {
    const base = `/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(databaseId)}`;
    const { path, search, hash } = this.#history.route;
    return new URL(`${base}${path}${search}${hash}`, location.origin).href;
  }

  get orgId(): string {
    return this.#config.orgId;
  }

  get databaseId(): string {
    return this.#config.databaseId;
  }

  postToPage(message: object): void {
    this.#frame.getFrame().contentWindow?.postMessage({ ...message, sandboxBase: this.#config.sandboxBase }, "*");
  }

  /** Tell the page what the app says about itself now. */
  pushInfo(): void {
    this.postToPage({ type: SITE_HOST_MESSAGE, host: this.#deps.channel.info } satisfies SiteHostMessage);
  }

  /** Load the page again, where it was, as it is published now. */
  reload(opened: OpenedEmbed): void {
    Object.assign(this.#config, opened.config);
    this.#frame.replaceFrame(this.#sandboxUrl(this.#history.route), this.#history.getPageState());
  }

  /** Watch the site's own files, unless that is already so. */
  followPages(): void {
    this.#unfollowPages ??= this.#http.subscribe(
      {
        op: "subscribe",
        subId: "flamingo-embed-pages",
        collection: "flamingo:pages",
        collectionGroup: false,
        recursive: false,
        limit: 1,
        includeInitial: false,
      },
      (frame) => this.#onPagesFrame(frame),
    );
  }

  dispose(): void {
    clearTimeout(this.#quiet);
    removeEventListener("pagehide", this.#flushLogs);
    this.#unfollowPages?.();
    this.#frame.dispose();
  }

  #sandboxUrl({ path, search, hash }: ShellRoute): string {
    return `${this.#config.sandboxBase}${path}${search}${hash}`;
  }

  #onPagesFrame(frame: LiveQueryServerFrame): void {
    if (frame.op === "event" || frame.op === "overflow") {
      const now = Date.now();
      this.#changedAt ??= now;
      clearTimeout(this.#quiet);
      this.#quiet = setTimeout(() => {
        this.#changedAt = null;
        this.#deps.onOutdated();
      }, Math.min(PAGES_QUIET_MS, Math.max(0, this.#changedAt + PAGES_LONGEST_WAIT_MS - now)));
    } else if (frame.op === "error" && frame.code !== "UPSTREAM_UNAVAILABLE") {
      this.#unfollowPages?.();
      // Whoever may not read the site's files does without live reloads.
      if (frame.code === "RULE_DENIED") return;
      this.#unfollowPages = null;
      this.#deps.onRefused();
    }
  }
}

function emptyFrame(title: string): HTMLIFrameElement {
  const frame = document.createElement("iframe");
  frame.id = SITE_FRAME_ELEMENT_ID;
  frame.title = title;
  frame.setAttribute("allow", "clipboard-write; fullscreen");
  document.body.append(frame);
  return frame;
}
