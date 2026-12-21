import { throwHttpError } from "@flamingo/client";
import { API_CONNECTED_MESSAGE, FlamingoError, isValidApiId, type PageApiStatus } from "@flamingo/protocol";
import type { ShellConfig } from "../../sites/shell-config.ts";
import type { ShellAccess } from "./access.ts";

/** How long to look out for a sign-in whose window cannot be watched. */
const UNWATCHED_SIGN_IN_MS = 5 * 60 * 1000;

export interface ApiConnectionDeps {
  config: Pick<ShellConfig, "apiBase" | "databaseId">;
  access: ShellAccess;
  isSharedViewActive: () => boolean;
}

/** The outside APIs a page may use, and its viewer's accounts on them. */
export class ApiConnections {
  readonly #deps: ApiConnectionDeps;

  constructor(deps: ApiConnectionDeps) {
    this.#deps = deps;
  }

  async list(): Promise<PageApiStatus[]> {
    const { config, access } = this.#deps;
    const res = await access.fetch(`${config.apiBase}/apis`);
    if (!res.ok) await throwHttpError(res);
    return ((await res.json()) as { apis: PageApiStatus[] }).apis;
  }

  /** The provider's sign-in in a window of its own. Resolves when it is over, done or not. */
  async connect(apiId: string, signal?: AbortSignal): Promise<void> {
    this.assertMayChange(apiId, "connecting");
    const { config, access } = this.#deps;
    // Asked first: afterwards, no window may also mean that it opened outside this browser.
    const allowed = navigator.userActivation?.isActive ?? true;
    // Open first, while the click still counts as user activation for the shell.
    const popup = window.open(
      this.#url(apiId, "connect"),
      `flamingo-connect-${config.databaseId}-${apiId}`,
      "popup,width=560,height=720",
    );
    if (!popup && (access.windowsReportBack || !allowed)) {
      throw new FlamingoError("INVALID_QUERY", "The sign-in popup was blocked.", {
        hint: "Call site.apis.connect() directly from a click handler.",
      });
    }
    await (access.windowsReportBack
      ? this.#untilReported(apiId, popup!, signal)
      : this.#untilConnected(apiId, popup, signal));
  }

  async disconnect(apiId: string): Promise<void> {
    this.assertMayChange(apiId, "disconnecting");
    const res = await this.#deps.access.fetch(this.#url(apiId, "connection"), { method: "DELETE" });
    if (!res.ok) await throwHttpError(res);
  }

  assertMayChange(apiId: string, doing: "connecting" | "disconnecting"): void {
    if (this.#deps.isSharedViewActive()) {
      throw new FlamingoError("FORBIDDEN_SCOPE", `Stop sharing this tab before ${doing} an account.`);
    }
    if (typeof apiId !== "string" || !isValidApiId(apiId)) {
      throw new FlamingoError("INVALID_QUERY", "Invalid API identifier.", {
        hint: "Use a valid installed API ID from site.apis.list().",
      });
    }
  }

  #url(apiId: string, action: string): string {
    return `${this.#deps.config.apiBase}/apis/${encodeURIComponent(apiId)}/${action}`;
  }

  /**
   * The popup cuts its link back to this window first (see the connect route); the callback
   * page reports success on a same-origin channel.
   */
  #untilReported(apiId: string, popup: Window, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const channel = new BroadcastChannel(API_CONNECTED_MESSAGE);
      const done = () => {
        clearInterval(poll);
        channel.close();
        signal?.removeEventListener("abort", done);
        resolve();
      };
      channel.onmessage = (event: MessageEvent) => {
        const reply = event.data as { apiId?: unknown; databaseId?: unknown } | null;
        const databaseId = this.#deps.config.databaseId;
        if (reply?.apiId === apiId && (!reply.databaseId || reply.databaseId === databaseId)) done();
      };
      const poll = setInterval(() => {
        if (popup.closed) done();
      }, 500);
      signal?.addEventListener("abort", done);
    });
  }

  /** Nothing reaches this window from the one that opened: ask Flamingo instead. */
  async #untilConnected(apiId: string, popup: Window | null, signal?: AbortSignal): Promise<void> {
    const connected = async () => (await this.list().catch(() => [])).find((api) => api.id === apiId)?.connected;
    // Connecting again changes nothing that could be asked for: then only the window tells.
    const reconnecting = await connected();
    if (reconnecting && !popup) return;
    const deadline = Date.now() + UNWATCHED_SIGN_IN_MS;
    while (!signal?.aborted && !popup?.closed && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      if (!reconnecting && (await connected())) return;
    }
  }
}
