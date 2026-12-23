import {
  sanitizeSiteState,
  SITE_HISTORY_INIT_MESSAGE,
  SITE_POPSTATE_MESSAGE,
} from "@flamingo/protocol";
import { resolveShellTargetUrl, type ShellHistoryHandle, type ShellRoute } from "../shell-history.ts";

export interface EmbedHistoryDeps {
  siteBase: string;
  initial: ShellRoute;
  postToPage(message: object): void;
  /** Load the page at `route` as a new document. */
  load(route: ShellRoute, pageState: unknown): void;
  onRouteChanged(route: ShellRoute): void;
}

interface Entry {
  /** Entries of one document are moved between without loading it again. */
  document: number;
  route: ShellRoute;
  pageState: unknown;
}

const MAX_ENTRIES = 200;

/**
 * An embedded page's history, kept to itself: in the browser's, each of its steps would be one of
 * the app's, whose Back button would then move the panel.
 */
export class EmbedHistory implements ShellHistoryHandle {
  readonly #deps: EmbedHistoryDeps;
  #entries: Entry[];
  #index = 0;
  #documents = 0;

  constructor(deps: EmbedHistoryDeps) {
    this.#deps = deps;
    this.#entries = [{ document: 0, route: deps.initial, pageState: null }];
  }

  get route(): ShellRoute {
    return this.#current.route;
  }

  get #current(): Entry {
    return this.#entries[this.#index]!;
  }

  getPageState(): unknown {
    return this.#current.pageState;
  }

  handleFrameReady(): void {
    this.#deps.postToPage({ type: SITE_HISTORY_INIT_MESSAGE, state: this.#current.pageState });
  }

  handleLocationMessage(msg: Parameters<ShellHistoryHandle["handleLocationMessage"]>[0]): void {
    const route = this.#resolve(msg);
    if (!route) return;
    const push = msg.mode === "push";
    const pageState = msg.state !== undefined ? sanitizeSiteState(msg.state) : push ? null : this.#current.pageState;
    this.#enter({ document: this.#current.document, route, pageState }, push);
  }

  handleNavigateMessage(msg: Parameters<ShellHistoryHandle["handleNavigateMessage"]>[0]): void {
    const route = this.#resolve(msg);
    if (!route) return;
    this.#enter({ document: ++this.#documents, route, pageState: sanitizeSiteState(msg.state ?? null) }, msg.replace !== true);
    this.#deps.load(route, this.#current.pageState);
  }

  handleHistoryGoMessage(delta: unknown): void {
    if (typeof delta !== "number" || !Number.isFinite(delta)) return;
    const next = Math.max(0, Math.min(this.#entries.length - 1, this.#index + Math.trunc(delta)));
    if (next === this.#index) return;
    const from = this.#current;
    this.#index = next;
    const { document, route, pageState } = this.#current;
    if (document === from.document) {
      this.#deps.postToPage({ type: SITE_POPSTATE_MESSAGE, ...route, state: pageState });
    } else {
      this.#deps.load(route, pageState);
    }
    this.#deps.onRouteChanged(route);
  }

  #resolve(msg: { path?: unknown; search?: unknown; hash?: unknown }): ShellRoute | null {
    const target = resolveShellTargetUrl(this.#deps.siteBase, location.origin, msg.path, msg.search, msg.hash);
    return target && { path: target.path, search: target.search, hash: target.hash };
  }

  #enter(entry: Entry, push: boolean): void {
    this.#entries.splice(push ? this.#index + 1 : this.#index, push ? Infinity : 1, entry);
    if (push) this.#index++;
    const excess = this.#entries.length - MAX_ENTRIES;
    if (excess > 0) {
      this.#entries.splice(0, excess);
      this.#index -= excess;
    }
    this.#deps.onRouteChanged(entry.route);
  }
}
