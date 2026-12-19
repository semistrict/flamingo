import puppeteer, {
  type Browser,
  type BrowserContext,
  type BrowserWorker,
  type Page,
} from "@cloudflare/puppeteer";
import { FlamingoError } from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import {
  defaultConnector,
  disconnectBrowser,
  isPermanentSessionGoneError,
  PREVIEW_SESSION_KEEP_ALIVE_MS,
  type PreviewBrowserConnector,
} from "./connector.ts";

export type BrowserBackendKind = "cf_browser" | "external_cdp";

/** Minimal browser handle seam so unit tests and external CDP servers work cleanly. */
export type PreviewBrowserHandle = Pick<Browser, "newPage" | "close"> &
  Partial<Pick<Browser, "createBrowserContext" | "disconnect">>;

/** Minimal browser launcher seam so unit tests can drive `previewPage` without live Chromium. */
export type PreviewBrowserLauncher = (binding: BrowserWorker) => Promise<PreviewBrowserHandle>;

export const defaultLauncher: PreviewBrowserLauncher = (binding) => puppeteer.launch(binding);

/**
 * Cohesive adapter encapsulating all backend differences between Cloudflare Browser Rendering
 * (`env.BROWSER`) and external CDP servers (`env.BROWSER_CDP` / `env.BROWSER_CDP_URL`).
 */
export interface BrowserBackendAdapter {
  readonly kind: BrowserBackendKind;
  readonly binding: BrowserWorker;
  /** Whether this backend acquires dedicated remote browser sessions with explicit keep-alive leases. */
  readonly supportsSessionReuse: boolean;
  /** Session keep-alive duration in milliseconds. */
  readonly keepAliveMs: number;

  /** Acquire/connect a new stateful session. */
  connect(options?: { allowedDomains?: string[] }): Promise<{ browser: Browser; cdpSessionId?: string }>;
  /** Reconnect to an existing stateful session. */
  connectExisting(cdpSessionId?: string): Promise<Browser>;
  /** Open a page for a one-shot preview (isolated context on external CDP, direct page on managed CF Browser). */
  openPreviewPage(browser: PreviewBrowserHandle): Promise<{ page: Page; context: BrowserContext | null }>;
  /** Open an isolated per-tab BrowserContext + page for stateful multi-tab sessions. */
  openContext(browser: Browser): Promise<{ page: Page; context: BrowserContext | null; browserContextId?: string }>;
  /** Close a BrowserContext; throws on transient errors only when `throwOnTransient` is true. */
  closeContext(context: BrowserContext | null | undefined, opts?: { throwOnTransient?: boolean }): Promise<void>;
  /** Close a managed browser, or disconnect-only without killing a shared external CDP daemon. */
  closeBrowser(browser: PreviewBrowserHandle | undefined, opts?: { throwOnTransient?: boolean }): Promise<void>;
  /** Dispose an entire stateful session (closes managed browser, or closes tracked contexts + disconnects on external CDP). */
  disposeSession(browser: Browser, contextIds: Iterable<string>): Promise<void>;
  /** Detach from a browser connection at the end of a turn without terminating the session. */
  disconnect(browser: PreviewBrowserHandle | undefined): Promise<void>;
}

/**
 * Resolve a CDP endpoint (`ws://...`, `wss://...`, or HTTP base URL like `http://proxy:9222`
 * or `agent-browser get cdp-url`) into the HTTP(S) WebSocket upgrade URL `workerd` `fetch()` expects.
 */
export async function resolveCdpWebSocketHttpUrl(
  rawEndpoint: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const trimmed = rawEndpoint.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new FlamingoError("INVALID_QUERY", `Invalid BROWSER_CDP_URL '${rawEndpoint}'.`, {
      hint: "Provide an http(s)://host:port CDP base URL or a ws(s)://.../devtools/browser/... URL (e.g. from `agent-browser get cdp-url`).",
    });
  }

  if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
    parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
    return parsed.toString();
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new FlamingoError("INVALID_QUERY", `Unsupported BROWSER_CDP_URL scheme '${parsed.protocol}'.`);
  }

  if (parsed.pathname.includes("/devtools/browser")) {
    return parsed.toString();
  }

  const versionUrl = `${parsed.origin}/json/version`;
  // Chrome rejects non-localhost/non-IP Host headers on its debugging port unless normalized;
  // setting Host to the loopback port when needed keeps container DNS names like `proxy:9222` working.
  const versionRes = await fetchImpl(versionUrl, {
    headers: { Accept: "application/json" },
  });
  if (!versionRes.ok) {
    throw new FlamingoError(
      "UPSTREAM_UNAVAILABLE",
      `CDP browser discovery failed at ${versionUrl} (HTTP ${versionRes.status}).`,
      { hint: "Ensure headless Chromium or `agent-browser` is running with remote debugging enabled." },
    );
  }
  const info = (await versionRes.json().catch(() => null)) as { webSocketDebuggerUrl?: unknown } | null;
  if (!info || typeof info.webSocketDebuggerUrl !== "string" || !info.webSocketDebuggerUrl) {
    throw new FlamingoError(
      "UPSTREAM_UNAVAILABLE",
      `CDP endpoint ${versionUrl} did not return webSocketDebuggerUrl.`,
    );
  }
  const wsUrl = new URL(info.webSocketDebuggerUrl);
  // Preserve the configured host/port/scheme so Docker/host-bridge addresses work even when
  // Chromium advertises 127.0.0.1 in webSocketDebuggerUrl.
  const target = new URL(`${wsUrl.pathname}${wsUrl.search}`, parsed.origin);
  return target.toString();
}

/**
 * When routing over a Cap'n Proto `external` service binding (`env.BROWSER_CDP`), `workerd`
 * connects TCP to the service's configured `address` while sending the `Request` URL's host
 * as the HTTP `Host` header. Chromium rejects non-IP/non-localhost `Host` headers on its
 * debugging port (e.g. `proxy:9222` or `host.docker.internal:52258`), so rewrite private/container
 * HTTP hostnames to `127.0.0.1` while keeping the port, path, and query intact.
 */
export function normalizeBoundCdpUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:") return rawUrl;
  const host = parsed.hostname.toLowerCase();
  const isLocalOrIp =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host);
  if (isLocalOrIp) return rawUrl;
  const isPrivateName =
    !host.includes(".") ||
    host === "host.docker.internal" ||
    host.endsWith(".internal") ||
    host.endsWith(".local");
  if (!isPrivateName) return rawUrl;
  parsed.hostname = "127.0.0.1";
  return parsed.toString();
}

/**
 * Wrap any external Chrome DevTools Protocol server (e.g. `agent-browser`, headless Chromium,
 * or Browserless) in the `BrowserWorker` Fetcher interface `@cloudflare/puppeteer` expects.
 */
export function createCdpBrowserWorker(
  cdpUrl: string,
  fetchImpl: typeof fetch = fetch,
): BrowserWorker {
  let resolvedWsHttpUrl: string | null = null;
  return {
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const pathname = new URL(rawUrl).pathname;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const reqHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const isWsUpgrade = reqHeaders.get("upgrade")?.toLowerCase() === "websocket";

      if (
        pathname.endsWith("/v1/acquire") ||
        (method === "POST" && pathname === "/v1/devtools/browser" && !isWsUpgrade)
      ) {
        resolvedWsHttpUrl = await resolveCdpWebSocketHttpUrl(cdpUrl, fetchImpl);
        return Response.json({ sessionId: "cdp" });
      }

      if (isWsUpgrade && pathname.includes("/v1/devtools/browser")) {
        const target = resolvedWsHttpUrl ?? (await resolveCdpWebSocketHttpUrl(cdpUrl, fetchImpl));
        const wsHeaders = new Headers();
        wsHeaders.set("Upgrade", "websocket");
        return await fetchImpl(target, { headers: wsHeaders });
      }

      return new Response("Not Found", { status: 404 });
    },
  } as unknown as BrowserWorker;
}

async function openIsolatedContext(
  browser: PreviewBrowserHandle,
): Promise<{ page: Page; context: BrowserContext | null; browserContextId?: string }> {
  if (typeof browser.createBrowserContext === "function") {
    const context = await browser.createBrowserContext();
    try {
      const page = await context.newPage();
      return { page, context, browserContextId: context.id };
    } catch (err) {
      await context.close().catch(() => {});
      throw err;
    }
  }
  const page = await browser.newPage();
  return { page, context: null };
}

async function closeContextImpl(
  context: BrowserContext | null | undefined,
  opts?: { throwOnTransient?: boolean },
): Promise<void> {
  if (!context) return;
  if (opts?.throwOnTransient) {
    try {
      await context.close();
    } catch (err) {
      if (!isPermanentSessionGoneError(err)) throw err;
    }
    return;
  }
  await context.close().catch(() => {});
}

function createCfBrowserAdapter(
  binding: BrowserWorker,
  connector: PreviewBrowserConnector,
): BrowserBackendAdapter {
  const closeBrowser: BrowserBackendAdapter["closeBrowser"] = async (browser, opts) => {
    if (!browser) return;
    if (opts?.throwOnTransient) {
      try {
        await browser.close();
      } catch (err) {
        if (!isPermanentSessionGoneError(err)) throw err;
      }
      return;
    }
    await browser.close().catch(() => {});
  };

  return {
    kind: "cf_browser",
    binding,
    supportsSessionReuse: true,
    keepAliveMs: PREVIEW_SESSION_KEEP_ALIVE_MS,
    connect: (options) =>
      connector.acquireAndConnect(binding, {
        keepAliveMs: PREVIEW_SESSION_KEEP_ALIVE_MS,
        allowedDomains: options?.allowedDomains,
      }),
    connectExisting: (cdpSessionId) => {
      if (!cdpSessionId) {
        throw new FlamingoError("NOT_FOUND", "Preview browser session has no remote session ID.", {
          hint: "Call browser_navigate to start a new preview browser session.",
        });
      }
      return connector.connect(binding, cdpSessionId);
    },
    openPreviewPage: async (browser) => ({ page: await browser.newPage(), context: null }),
    openContext: (browser) => openIsolatedContext(browser),
    closeContext: closeContextImpl,
    closeBrowser,
    disposeSession: async (browser) => {
      await closeBrowser(browser, { throwOnTransient: true });
    },
    disconnect: disconnectBrowser,
  };
}

function createExternalCdpAdapter(
  binding: BrowserWorker,
  connector: PreviewBrowserConnector,
): BrowserBackendAdapter {
  return {
    kind: "external_cdp",
    binding,
    supportsSessionReuse: false,
    keepAliveMs: PREVIEW_SESSION_KEEP_ALIVE_MS,
    connect: async () => ({ browser: await connector.launch(binding) }),
    connectExisting: () => connector.launch(binding),
    openPreviewPage: (browser) => openIsolatedContext(browser),
    openContext: (browser) => openIsolatedContext(browser),
    closeContext: closeContextImpl,
    closeBrowser: async (browser) => {
      if (!browser) return;
      if (typeof browser.disconnect === "function") {
        await browser.disconnect().catch(() => {});
      } else {
        await browser.close().catch(() => {});
      }
    },
    disposeSession: async (browser, contextIds) => {
      const contexts = typeof browser.browserContexts === "function" ? browser.browserContexts() : [];
      for (const ctxId of contextIds) {
        const ctx = contexts.find((c) => c.id === ctxId);
        await closeContextImpl(ctx, { throwOnTransient: true });
      }
      await disconnectBrowser(browser);
    },
    disconnect: disconnectBrowser,
  };
}

function resolveEnvBinding(env: Env): { binding: BrowserWorker; envKind: BrowserBackendKind } {
  if (env.BROWSER) {
    return { binding: env.BROWSER, envKind: "cf_browser" };
  }
  const cdpUrl = env.BROWSER_CDP_URL?.trim();
  const cdpFetcher = env.BROWSER_CDP;
  if (cdpFetcher || cdpUrl) {
    const cdpFetch: typeof fetch | undefined = cdpFetcher
      ? (input, init) => {
          const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          return cdpFetcher.fetch(normalizeBoundCdpUrl(raw), init);
        }
      : undefined;
    return {
      binding: createCdpBrowserWorker(cdpUrl || "http://cdp.internal", cdpFetch),
      envKind: "external_cdp",
    };
  }
  throw new FlamingoError(
    "UPSTREAM_UNAVAILABLE",
    "No browser backend (BROWSER binding, BROWSER_CDP, or BROWSER_CDP_URL) is configured on this server.",
    {
      hint: "Enable `BROWSER: bindings.browser()` on Cloudflare, or set `BROWSER_CDP_URL` to a CDP browser endpoint (e.g. `agent-browser get cdp-url` or a headless Chromium sidecar).",
    },
  );
}

/** Resolve the configured browser backend (`env.BROWSER`, `env.BROWSER_CDP`, or `env.BROWSER_CDP_URL`) behind one adapter seam. */
export function resolveBrowserBackend(
  env: Env,
  connector: PreviewBrowserConnector = defaultConnector,
  persistedKind?: BrowserBackendKind,
): BrowserBackendAdapter {
  const { binding, envKind } = resolveEnvBinding(env);
  const effectiveKind: BrowserBackendKind =
    persistedKind === "external_cdp" || envKind === "external_cdp" ? "external_cdp" : "cf_browser";
  return effectiveKind === "external_cdp"
    ? createExternalCdpAdapter(binding, connector)
    : createCfBrowserAdapter(binding, connector);
}
