import puppeteer, { type Browser, type BrowserContext, type BrowserWorker, type Page } from "@cloudflare/puppeteer";
import { missingFeatureError } from "@flamingo/commands";
import { FlamingoError, toFlamingoError } from "@flamingo/protocol";
import type { Env } from "../env.ts";

/** The browsers `site_preview` can render in: Cloudflare Browser Rendering, or any Chrome over CDP. */

export type BrowserBackendKind = "cf_browser" | "external_cdp";

/** Minimal browser handle seam so unit tests and external CDP servers work cleanly. */
export type PreviewBrowserHandle = Pick<Browser, "newPage" | "close"> &
  Partial<Pick<Browser, "createBrowserContext" | "disconnect">>;

/** Minimal browser launcher seam so unit tests can drive `previewPage` without live Chromium. */
export type PreviewBrowserLauncher = (binding: BrowserWorker) => Promise<PreviewBrowserHandle>;

export const defaultLauncher: PreviewBrowserLauncher = (binding) => puppeteer.launch(binding);

export interface BrowserBackendAdapter {
  readonly kind: BrowserBackendKind;
  readonly binding: BrowserWorker;
  openPreviewPage(browser: PreviewBrowserHandle): Promise<{ page: Page; context: BrowserContext | null }>;
  closeContext(context: BrowserContext | null | undefined): Promise<void>;
  closeBrowser(browser: PreviewBrowserHandle | undefined): Promise<void>;
}

/**
 * Resolve a CDP endpoint (`ws://...`, `wss://...`, or HTTP base URL like `http://proxy:9222`)
 * into the HTTP(S) WebSocket upgrade URL `workerd` `fetch()` expects.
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
      hint: "Provide an http(s)://host:port CDP base URL or a ws(s)://.../devtools/browser/... URL.",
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
  const versionRes = await fetchImpl(versionUrl, {
    headers: { Accept: "application/json" },
  });
  if (!versionRes.ok) {
    throw new FlamingoError(
      "UPSTREAM_UNAVAILABLE",
      `CDP browser discovery failed at ${versionUrl} (HTTP ${versionRes.status}).`,
      { hint: "Ensure headless Chromium is running with remote debugging enabled." },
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
  const target = new URL(`${wsUrl.pathname}${wsUrl.search}`, parsed.origin);
  return target.toString();
}

/**
 * Rewrite private/container HTTP hostnames to `127.0.0.1` for Chromium's Host header check
 * when routing over a Cap'n Proto external service binding (`env.BROWSER_CDP`).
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

/** Wrap an external Chrome DevTools Protocol server in the `BrowserWorker` Fetcher interface. */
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
): Promise<{ page: Page; context: BrowserContext | null }> {
  if (typeof browser.createBrowserContext === "function") {
    const context = await browser.createBrowserContext();
    try {
      const page = await context.newPage();
      return { page, context };
    } catch (err) {
      await context.close().catch(() => {});
      throw err;
    }
  }
  return { page: await browser.newPage(), context: null };
}

/** Resolve the configured stateless browser backend (`env.BROWSER`, `env.BROWSER_CDP`, or `env.BROWSER_CDP_URL`). */
export function resolveBrowserBackend(env: Env): BrowserBackendAdapter {
  const closeContext = async (context: BrowserContext | null | undefined) => {
    if (context) await context.close().catch(() => {});
  };

  if (env.BROWSER) {
    return {
      kind: "cf_browser",
      binding: env.BROWSER,
      openPreviewPage: async (browser) => ({ page: await browser.newPage(), context: null }),
      closeContext,
      closeBrowser: async (browser) => {
        if (browser) await browser.close().catch(() => {});
      },
    };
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
      kind: "external_cdp",
      binding: createCdpBrowserWorker(cdpUrl || "http://cdp.internal", cdpFetch),
      openPreviewPage: openIsolatedContext,
      closeContext,
      closeBrowser: async (browser) => {
        if (!browser) return;
        if (typeof browser.disconnect === "function") {
          await browser.disconnect().catch(() => {});
        } else {
          await browser.close().catch(() => {});
        }
      },
    };
  }

  throw missingFeatureError("browser");
}

export function isNavigationTimeout(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "TimeoutError" || /timed out/i.test(err.message);
}

export function mapBrowserError(err: unknown): FlamingoError {
  if (err instanceof FlamingoError) return err;
  if (err instanceof Error && err.message.trim().startsWith("{")) {
    const unwrapped = toFlamingoError(err);
    if (unwrapped.code !== "INTERNAL_ERROR" || unwrapped.message !== err.message) {
      return unwrapped;
    }
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/\b429\b|rate limit|browser time limit|too many/i.test(message)) {
    return new FlamingoError("RATE_LIMITED", `Browser rendering rate limit reached: ${message}`, {
      hint: "Wait a moment and retry site_preview.",
      cause: err,
    });
  }
  return new FlamingoError("UPSTREAM_UNAVAILABLE", `Page preview failed in browser runtime: ${message}`, {
    hint: "Verify the BROWSER binding or BROWSER_CDP_URL endpoint is reachable and retry.",
    cause: err,
  });
}
