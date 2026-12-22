import { throwHttpError } from "@flamingo/client";
import { API_CONNECTED_MESSAGE, FlamingoError, isValidApiId, type PageApiStatus } from "@flamingo/protocol";
import type { ShellConfig } from "../../sites/shell-config.ts";
import type { ShellAccess } from "./access.ts";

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
    const { config } = this.#deps;
    // Open first, while the click still counts as user activation for the shell.
    const popup = window.open(
      this.#url(apiId, "connect"),
      `flamingo-connect-${config.databaseId}-${apiId}`,
      "popup,width=560,height=720",
    );
    if (!popup) {
      throw new FlamingoError("INVALID_QUERY", "The sign-in popup was blocked.", {
        hint: "Call site.apis.connect() directly from a click handler.",
      });
    }
    await this.#untilReported(apiId, popup, signal);
  }

  async disconnect(apiId: string): Promise<void> {
    this.assertMayChange(apiId, "disconnecting");
    const res = await this.#deps.access.fetch(this.#url(apiId, "connection"), { method: "DELETE" });
    if (!res.ok) await throwHttpError(res);
  }

  /** The API as it is, if the viewer needn't do anything to use it. */
  async requireReady(apiId: string): Promise<PageApiStatus> {
    const api = (await this.list()).find(({ id }) => id === apiId);
    if (!api) throw new FlamingoError("NOT_FOUND", `This page has no outside API '${apiId}'.`);
    if (api.needsGrant || api.connected === false) this.assertMayChange(apiId, "connecting");
    return api;
  }

  assertMayChange(apiId: string, doing: "connecting" | "disconnecting"): void {
    if (this.#deps.isSharedViewActive()) {
      throw new FlamingoError("FORBIDDEN_SCOPE", `Stop sharing this tab before ${doing} an account.`);
    }
    if (!this.#deps.access.canConnectAccounts) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Accounts can't be connected from inside another app.", {
        hint: "Let the page use an API whose credential belongs to the organization.",
      });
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
}
