import puppeteer, { type Browser, type BrowserWorker, type Frame, type HTTPRequest, type Page } from "@cloudflare/puppeteer";
import {
  doNames,
  FlamingoError,
  renderSiteThemeHeadMarkup,
  resolvePreviewDevice,
  resolveShellBackgroundCss,
  toFlamingoError,
  type AuthContext,
  type BrowserRoleInfo,
  type OrgThemeRecord,
  type PagePreviewAction,
  type PagePreviewConsoleEntry,
  type PagePreviewFailedRequest,
  type PagePreviewInput,
  type PagePreviewResult,
  type OrgOverview,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { assertDatabaseGrant } from "../auth.ts";
import { injectSandboxBootstrap, renderShell } from "./pages.ts";
import { mintSitePreviewToken, SITE_PREVIEW_COOKIE } from "./preview-token.ts";
import { mintSandboxToken } from "./sandbox-token.ts";
import { SANDBOX_RESOURCE_HEADERS, sandboxCsp, shellCsp } from "./security.ts";
import { SITE_FRAME_ELEMENT_ID, type ShellConfig } from "./shell-config.ts";
import { resolvePreviewAuth, resolveViewerName, shellCachePartition } from "./viewer.ts";

export const MAX_CAPTURE_HEIGHT = 12_000;
export const NAVIGATION_TIMEOUT_MS = 20_000;
const FRAME_WAIT_TIMEOUT_MS = 10_000;
const FONTS_WAIT_TIMEOUT_MS = 2_000;
const MAX_CONSOLE_ENTRIES = 100;
const MAX_PAGE_ERRORS = 50;
const MAX_FAILED_REQUESTS = 50;
const MAX_MESSAGE_CHARS = 1000;
export const STANDALONE_PREVIEW_PATH = "/__flamingo/preview";

/** Resolve the configured browser backend (`env.BROWSER`, `env.BROWSER_CDP`, or `env.BROWSER_CDP_URL`). */
export function resolveBrowserBinding(env: Env): {
  binding: BrowserWorker;
  isExternalCdp: boolean;
} {
  const cdpUrl = env.BROWSER_CDP_URL?.trim();
  const cdpFetch: typeof fetch | undefined = env.BROWSER_CDP
    ? (input, init) => {
        const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        return env.BROWSER_CDP!.fetch(normalizeBoundCdpUrl(raw), init);
      }
    : undefined;
  const binding =
    env.BROWSER ??
    (env.BROWSER_CDP || cdpUrl ? createCdpBrowserWorker(cdpUrl || "http://cdp.internal", cdpFetch) : null);
  const isExternalCdp = !env.BROWSER && Boolean(env.BROWSER_CDP || cdpUrl);
  if (!binding) {
    throw new FlamingoError(
      "UPSTREAM_UNAVAILABLE",
      "No browser backend (BROWSER binding, BROWSER_CDP, or BROWSER_CDP_URL) is configured on this server.",
      {
        hint: "Enable `BROWSER: bindings.browser()` on Cloudflare, or set `BROWSER_CDP_URL` to a CDP browser endpoint (e.g. `agent-browser get cdp-url` or a headless Chromium sidecar).",
      },
    );
  }
  return { binding, isExternalCdp };
}

/** Minimal browser handle seam so unit tests and external CDP servers work cleanly. */
export type PreviewBrowserHandle = Pick<Browser, "newPage" | "close"> &
  Partial<Pick<Browser, "createBrowserContext" | "disconnect">>;

/** Minimal browser launcher seam so unit tests can drive `previewPage` without live Chromium. */
export type PreviewBrowserLauncher = (binding: BrowserWorker) => Promise<PreviewBrowserHandle>;

const defaultLauncher: PreviewBrowserLauncher = (binding) => puppeteer.launch(binding);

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

/** Normalize a database-relative route (e.g. `"/"`, `"tasks?status=open#top"`). Rejects absolute URLs. */
export function normalizePreviewRoute(rawRoute: string | undefined): {
  /** Leading-slashless path passed to `DatabaseDO.resolveSitePage` (e.g. `""` or `"tasks"`). */
  routePath: string;
  /** Canonical pathname starting with `/` (e.g. `"/"` or `"/tasks"`). */
  pathname: string;
  /** Query string including leading `?`, or `""`. */
  search: string;
  /** Fragment including leading `#`, or `""`. */
  hash: string;
  /** Full canonical route for display (`pathname + search + hash`). */
  display: string;
} {
  const raw = (rawRoute ?? "/").trim();
  if (!raw) {
    return { routePath: "", pathname: "/", search: "", hash: "", display: "/" };
  }
  if (raw.startsWith("//") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Preview route '${raw}' must be a database-relative path (e.g. '/' or '/tasks?tab=open').`,
      { hint: "Omit scheme and host; pass a path starting with '/'." },
    );
  }
  const prefixed = raw.startsWith("/") ? raw : `/${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(prefixed, "https://flamingo.invalid");
  } catch {
    throw new FlamingoError("INVALID_QUERY", `Invalid preview route '${raw}'.`);
  }
  if (parsed.origin !== "https://flamingo.invalid") {
    throw new FlamingoError("INVALID_QUERY", `Preview route '${raw}' must be a database-relative path.`);
  }
  const pathname = parsed.pathname || "/";
  const routePath = pathname.replace(/^\/+/, "");
  return {
    routePath,
    pathname,
    search: parsed.search,
    hash: parsed.hash,
    display: `${pathname}${parsed.search}${parsed.hash}`,
  };
}

/** Redact sealed sandbox tokens before echoing URLs in preview diagnostics. */
export function sanitizeDiagnosticUrl(rawUrl: string): string {
  return rawUrl.replace(/\/sandbox(?:-ext)?\/[^/?#]+/g, (match) =>
    match.startsWith("/sandbox-ext/") ? "/sandbox-ext/<redacted>" : "/sandbox/<redacted>",
  );
}

function truncateText(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text;
}

export function isAllowedRequestUrl(rawUrl: string, originUrl: URL): boolean {
  if (rawUrl.startsWith("data:") || rawUrl.startsWith("blob:") || rawUrl.startsWith("about:")) {
    return true;
  }
  try {
    const u = new URL(rawUrl);
    if ((u.protocol === "http:" || u.protocol === "https:") && u.origin === originUrl.origin) {
      return true;
    }
    if ((u.protocol === "ws:" || u.protocol === "wss:") && u.host === originUrl.host) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isNavigationTimeout(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "TimeoutError" || /timed out/i.test(err.message);
}

export function mapBrowserError(err: unknown): FlamingoError {
  if (err instanceof FlamingoError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (/\b429\b|rate limit|browser time limit|too many/i.test(message)) {
    return new FlamingoError("RATE_LIMITED", `Browser rendering rate limit reached: ${message}`, {
      hint: "Wait a moment and retry pages_preview.",
      cause: err,
    });
  }
  return new FlamingoError("UPSTREAM_UNAVAILABLE", `Page preview failed in browser runtime: ${message}`, {
    hint: "Verify the BROWSER binding or BROWSER_CDP_URL endpoint is reachable and retry.",
    cause: err,
  });
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export async function waitForSiteFrame(page: Page, sandboxBase: string | null, origin: string): Promise<Frame> {
  const initialHandle = await page.$(`#${SITE_FRAME_ELEMENT_ID}`).catch(() => null);
  if (!initialHandle) return page.mainFrame();

  const deadline = Date.now() + FRAME_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const handle = await page.$(`#${SITE_FRAME_ELEMENT_ID}`).catch(() => null);
    const frame = handle ? await handle.contentFrame().catch(() => null) : null;
    if (frame) {
      const frameUrl = frame.url();
      const urlMatches = sandboxBase ? frameUrl.startsWith(`${origin}${sandboxBase}`) : frameUrl.startsWith(`${origin}/sandbox/`);
      if (urlMatches) {
        const ready = await frame
          .evaluate(() => document.readyState === "complete")
          .catch(() => false);
        if (ready) return frame;
      }
    }
    await sleep(50);
  }
  // Fall back to whatever frame exists (e.g. a slow script kept readyState at interactive).
  const handle = await page.$(`#${SITE_FRAME_ELEMENT_ID}`).catch(() => null);
  const frame = handle ? await handle.contentFrame().catch(() => null) : null;
  return frame ?? page.mainFrame();
}

async function runPreviewActions(frame: Frame, actions: readonly PagePreviewAction[]): Promise<void> {
  for (const action of actions) {
    if (action.op === "wait") {
      if (action.selector) {
        await frame.waitForSelector(action.selector, { timeout: Math.min(action.ms ?? 5_000, 5_000) });
      } else {
        await sleep(Math.min(Math.max(action.ms ?? 250, 0), 5_000));
      }
      continue;
    }
    if (action.op === "click") {
      await frame.waitForSelector(action.selector, { timeout: 5_000 });
      await frame.click(action.selector);
      continue;
    }
    if (action.op === "fill") {
      await frame.waitForSelector(action.selector, { timeout: 5_000 });
      await frame.evaluate(
        (selector: string, value: string) => {
          const el = document.querySelector(selector) as
            | HTMLInputElement
            | HTMLTextAreaElement
            | HTMLSelectElement
            | null;
          if (!el) throw new Error(`Element not found for fill: ${selector}`);
          el.focus();
          el.value = value;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        },
        action.selector,
        action.value,
      );
    }
  }
}

export async function settleFrame(frame: Frame, waitMs: number): Promise<void> {
  await Promise.race([
    frame
      .evaluate(async () => {
        if ("fonts" in document && document.fonts?.ready) {
          await document.fonts.ready;
        }
      })
      .catch(() => {}),
    sleep(FONTS_WAIT_TIMEOUT_MS),
  ]);
  await sleep(waitMs);
  await frame
    .evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    .catch(() => {});
}

function injectStandaloneTheme(html: string, themeMarkup: string): string {
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + themeMarkup + html.slice(head.index + head[0].length);
  const root = /<html(\s[^>]*)?>/i.exec(html);
  if (root) return html.slice(0, root.index + root[0].length) + themeMarkup + html.slice(root.index + root[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  return doctype ? html.slice(0, doctype[0].length) + themeMarkup + html.slice(doctype[0].length) : themeMarkup + html;
}

export interface PreparedPreview {
  mode: "saved" | "draft" | "standalone";
  targetUrl: string;
  framed: boolean;
  databaseId?: string;
  routeDisplay?: string;
  siteUrl?: string;
  previewCookieToken?: string;
  sandboxBase?: string;
  roleInfo?: BrowserRoleInfo;
  /** Intercepted document responses keyed by `pathname` (for draft & standalone HTML modes). */
  interceptedHtml: Map<string, { body: string; headers: Record<string, string> }>;
}

export async function preparePreview(
  env: Env,
  origin: string,
  auth: AuthContext,
  input: Pick<
    PagePreviewInput,
    "databaseId" | "route" | "html" | "colorScheme" | "hideChrome" | "asRoles" | "asUser"
  >,
  opts?: { cookieTtlMs?: number },
): Promise<PreparedPreview> {
  const originUrl = new URL(origin);
  const interceptedHtml = new Map<string, { body: string; headers: Record<string, string> }>();

  const { auth: previewAuth, roleInfo } = await resolvePreviewAuth(env, auth, input.databaseId, {
    asRoles: input.asRoles,
    asUser: input.asUser,
  });

  // Mode 3: Standalone inline HTML (no database).
  if (!input.databaseId) {
    if (!input.html) {
      throw new FlamingoError("INVALID_QUERY", "Provide 'databaseId' or 'html' to preview.");
    }
    const standaloneThemeMarkup = renderSiteThemeHeadMarkup(
      { version: 0, updatedAt: "", updatedBy: null, theme: { appearance: input.colorScheme } },
      "inherit",
    );
    const body = standaloneThemeMarkup ? injectStandaloneTheme(input.html, standaloneThemeMarkup) : input.html;
    interceptedHtml.set(STANDALONE_PREVIEW_PATH, {
      body,
      headers: {
        ...SANDBOX_RESOURCE_HEADERS,
        "Content-Security-Policy": sandboxCsp(),
      },
    });
    return {
      mode: "standalone",
      targetUrl: `${origin}${STANDALONE_PREVIEW_PATH}`,
      framed: false,
      roleInfo,
      interceptedHtml,
    };
  }

  // Modes 1 & 2: Database-backed hosted site (saved route or draft HTML).
  const databaseId = input.databaseId;
  assertDatabaseGrant(auth, databaseId);
  const route = normalizePreviewRoute(input.route);

  const siteBase = `/sites/${encodeURIComponent(auth.orgId)}/${encodeURIComponent(databaseId)}`;
  const siteUrl = `${origin}${siteBase}${route.display}`;
  const previewCookieToken = await mintSitePreviewToken(env, {
    orgId: auth.orgId,
    databaseId,
    auth: previewAuth,
    hideChrome: input.hideChrome,
    ttlMs: opts?.cookieTtlMs,
  });

  // Mode 2: Draft inline HTML rendered inside this database's live Flamingo sandbox.
  if (input.html !== undefined) {
    const orgStub = env.ORG_DO.getByName(doNames.org(auth.orgId));
    const [overview, themeRecord] = (await Promise.all([
      orgStub.getOverview(),
      orgStub.getOrgTheme(),
    ])) as [OrgOverview, OrgThemeRecord | null];
    const dbMeta = overview.databases.find((d) => d.id === databaseId);
    if (!dbMeta) {
      throw new FlamingoError("NOT_FOUND", `Database '${databaseId}' not found.`, {
        hint: "Discover accessible databases with org_inspect.",
      });
    }
    const sandboxBase = `/sandbox/${await mintSandboxToken(env, previewAuth, databaseId)}`;
    const sandboxPathname = `${sandboxBase}${route.pathname}`;
    const sandboxUrl = `${sandboxPathname}${route.search}`;
    const apiBase = `/v1/orgs/${encodeURIComponent(auth.orgId)}/dbs/${encodeURIComponent(databaseId)}`;
    const viewerName = await resolveViewerName(env, previewAuth);
    const cachePartition = shellCachePartition(previewAuth);
    const config: ShellConfig = {
      orgId: auth.orgId,
      databaseId,
      databaseName: dbMeta.name,
      viewer: { uid: previewAuth.uid!, name: viewerName, principalType: previewAuth.principalType },
      viewerIsDeveloper: roleInfo.isDeveloper,
      chrome: !input.hideChrome,
      ...(cachePartition ? { cachePartition } : {}),
      siteBase,
      sandboxBase,
      apiBase,
      realtimeUrl: `${origin.replace(/^http/, "ws")}${apiBase}/realtime`,
    };
    const shellPathname = `${siteBase}${route.pathname}`;
    const shellBg = resolveShellBackgroundCss(themeRecord, "inherit");
    const themeMarkup = renderSiteThemeHeadMarkup(themeRecord, "inherit");
    interceptedHtml.set(shellPathname, {
      body: renderShell(config, sandboxUrl, shellBg),
      headers: {
        "Cache-Control": "no-store",
        "Referrer-Policy": "same-origin",
        "Content-Security-Policy": shellCsp(originUrl),
        "X-Content-Type-Options": "nosniff",
      },
    });
    interceptedHtml.set(sandboxPathname, {
      body: injectSandboxBootstrap(input.html, { siteBase, sandboxBase }, themeMarkup),
      headers: {
        ...SANDBOX_RESOURCE_HEADERS,
        "Content-Security-Policy": sandboxCsp(),
      },
    });
    return {
      mode: "draft",
      targetUrl: siteUrl,
      framed: true,
      databaseId,
      routeDisplay: route.display,
      siteUrl,
      previewCookieToken,
      sandboxBase,
      roleInfo,
      interceptedHtml,
    };
  }

  // Mode 1: Saved `flamingo:pages` route — pre-check page & permissions before launching Chromium.
  const dbStub = env.DATABASE_DO.getByName(doNames.database(auth.orgId, databaseId));
  let resolved;
  try {
    resolved = await dbStub.resolveSitePage(previewAuth, route.routePath);
  } catch (err) {
    throw toFlamingoError(err);
  }
  if (!resolved) {
    throw new FlamingoError("NOT_FOUND", `No page matches route '${route.display}' in database '${databaseId}'.`, {
      hint: "List saved pages with records_query on collection 'flamingo:pages', or pass 'html' to preview unsaved HTML.",
    });
  }
  if (!resolved.contentType.toLowerCase().includes("text/html")) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Route '${route.display}' serves '${resolved.contentType}', not HTML.`,
      { hint: "Pass an HTML route (such as '/') to pages_preview." },
    );
  }

  return {
    mode: "saved",
    targetUrl: siteUrl,
    framed: true,
    databaseId,
    routeDisplay: route.display,
    siteUrl,
    previewCookieToken,
    roleInfo,
    interceptedHtml,
  };
}

/**
 * Render a saved `flamingo:pages` route or inline HTML in Cloudflare Browser Rendering
 * (`env.BROWSER` via `@cloudflare/puppeteer`), returning a PNG screenshot plus layout and
 * console/error diagnostics.
 */
export async function previewPage(
  env: Env,
  origin: string,
  auth: AuthContext,
  input: PagePreviewInput,
  launcher: PreviewBrowserLauncher = defaultLauncher,
): Promise<PagePreviewResult> {
  // Always validate route, permissions, and page existence before checking/launching Chromium.
  const prepared = await preparePreview(env, origin, auth, input);

  const cdpUrl = env.BROWSER_CDP_URL?.trim();
  const cdpFetch: typeof fetch | undefined = env.BROWSER_CDP
    ? (input, init) => {
        const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        return env.BROWSER_CDP!.fetch(normalizeBoundCdpUrl(raw), init);
      }
    : undefined;
  const browserBinding =
    env.BROWSER ??
    (env.BROWSER_CDP || cdpUrl ? createCdpBrowserWorker(cdpUrl || "http://cdp.internal", cdpFetch) : null);
  const isExternalCdp = !env.BROWSER && Boolean(env.BROWSER_CDP || cdpUrl);

  if (!browserBinding) {
    throw new FlamingoError(
      "UPSTREAM_UNAVAILABLE",
      "No browser backend (BROWSER binding, BROWSER_CDP, or BROWSER_CDP_URL) is configured on this server.",
      {
        hint: "Enable `BROWSER: bindings.browser()` on Cloudflare, or set `BROWSER_CDP_URL` to a CDP browser endpoint (e.g. `agent-browser get cdp-url` or a headless Chromium sidecar).",
      },
    );
  }

  const originUrl = new URL(origin);
  const device = resolvePreviewDevice(input);

  const consoleEntries: PagePreviewConsoleEntry[] = [];
  const pageErrors: string[] = [];
  const failedRequests: PagePreviewFailedRequest[] = [];
  let consoleTruncated = false;
  let pageErrorsTruncated = false;
  let failedRequestsTruncated = false;
  const blockedByInterceptor = new WeakSet<HTTPRequest>();
  const blockedKeys = new Set<string>();

  const pushConsole = (type: string, text: string) => {
    if (consoleEntries.length >= MAX_CONSOLE_ENTRIES) {
      consoleTruncated = true;
      return;
    }
    consoleEntries.push({ type, text: truncateText(text) });
  };
  const pushPageError = (message: string) => {
    if (pageErrors.length >= MAX_PAGE_ERRORS) {
      pageErrorsTruncated = true;
      return;
    }
    pageErrors.push(truncateText(message));
  };
  const pushFailedRequest = (entry: PagePreviewFailedRequest) => {
    if (failedRequests.length >= MAX_FAILED_REQUESTS) {
      failedRequestsTruncated = true;
      return;
    }
    failedRequests.push({
      ...entry,
      url: sanitizeDiagnosticUrl(entry.url),
      reason: truncateText(entry.reason),
    });
  };

  let browser: PreviewBrowserHandle | undefined;
  let browserContext: Awaited<ReturnType<Browser["createBrowserContext"]>> | undefined;
  try {
    browser = await launcher(browserBinding);
    // For shared external CDP browsers (e.g. `agent-browser` or Chromium sidecar), isolate each
    // preview in its own incognito BrowserContext and disconnect without terminating the daemon.
    const page =
      isExternalCdp && typeof browser.createBrowserContext === "function"
        ? await (browserContext = await browser.createBrowserContext()).newPage()
        : await browser.newPage();

    if (device.userAgent) {
      await page.setUserAgent(device.userAgent);
    }
    await page.setViewport({
      width: device.width,
      height: device.height,
      deviceScaleFactor: device.deviceScaleFactor,
      isMobile: device.isMobile,
      hasTouch: device.hasTouch,
      isLandscape: device.isLandscape,
    });
    await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: input.colorScheme }]);

    if (prepared.previewCookieToken) {
      await page.setCookie({
        name: SITE_PREVIEW_COOKIE,
        value: prepared.previewCookieToken,
        url: origin,
        path: "/",
        httpOnly: true,
        sameSite: "Strict",
        secure: originUrl.protocol === "https:",
      });
    }

    page.on("console", (msg) => {
      pushConsole(msg.type(), msg.text());
    });
    page.on("pageerror", (err) => {
      pushPageError(err instanceof Error ? err.message : String(err));
    });
    page.on("requestfailed", (req) => {
      const errorText = req.failure()?.errorText ?? "request failed";
      if (
        blockedByInterceptor.has(req) ||
        (errorText === "net::ERR_BLOCKED_BY_CLIENT" && blockedKeys.has(`${req.method()} ${req.url()}`))
      ) {
        return;
      }
      pushFailedRequest({
        url: req.url(),
        method: req.method(),
        reason: errorText,
      });
    });
    page.on("response", (res) => {
      if (res.status() >= 400) {
        pushFailedRequest({
          url: res.url(),
          method: res.request().method(),
          status: res.status(),
          reason: res.statusText() || `HTTP ${res.status()}`,
        });
      }
    });

    await page.setRequestInterception(true);
    page.on("request", (req) => {
      if (req.isInterceptResolutionHandled()) return;
      const reqUrl = req.url();
      let pathname: string | null = null;
      try {
        const parsed = new URL(reqUrl);
        if (parsed.origin === originUrl.origin) pathname = parsed.pathname;
      } catch {
        // non-URL string
      }

      if (pathname === "/favicon.ico" && req.method() === "GET") {
        void req.respond({ status: 204, body: "" }).catch(() => {});
        return;
      }

      if (pathname && req.method() === "GET" && req.resourceType() === "document") {
        const synthetic = prepared.interceptedHtml.get(pathname);
        if (synthetic) {
          void req
            .respond({
              status: 200,
              contentType: "text/html; charset=utf-8",
              headers: synthetic.headers,
              body: synthetic.body,
            })
            .catch(() => {});
          return;
        }
      }

      if (isAllowedRequestUrl(reqUrl, originUrl)) {
        void req.continue().catch(() => {});
        return;
      }

      blockedByInterceptor.add(req);
      blockedKeys.add(`${req.method()} ${reqUrl}`);
      pushFailedRequest({
        url: reqUrl,
        method: req.method(),
        reason: "Blocked by Flamingo sandbox: use /npm/ for packages, /fonts/ for Google Fonts, or site.fetch() for outside APIs.",
      });
      void req.abort("blockedbyclient").catch(() => {});
    });

    let status: number | undefined;
    try {
      const response = await page.goto(prepared.targetUrl, {
        waitUntil: "networkidle2",
        timeout: NAVIGATION_TIMEOUT_MS,
      });
      status = response?.status();
    } catch (err) {
      if (!isNavigationTimeout(err)) throw err;
      pushConsole("warning", `Navigation did not reach network idle within ${NAVIGATION_TIMEOUT_MS}ms; capturing current state.`);
    }

    const targetFrame = prepared.framed
      ? await waitForSiteFrame(page, prepared.sandboxBase ?? null, origin)
      : page.mainFrame();

    await settleFrame(targetFrame, input.waitMs);
    if (input.actions && input.actions.length > 0) {
      await runPreviewActions(targetFrame, input.actions);
      await settleFrame(targetFrame, Math.min(input.waitMs, 500));
    }

    const metrics = await targetFrame
      .evaluate(() => {
        const docEl = document.documentElement;
        const body = document.body;
        const h = Math.max(
          docEl?.scrollHeight ?? 0,
          body?.scrollHeight ?? 0,
          docEl?.offsetHeight ?? 0,
          body?.offsetHeight ?? 0,
        );
        return {
          title: typeof document.title === "string" ? document.title : "",
          contentHeight: Number.isFinite(h) ? Math.ceil(h) : 0,
        };
      })
      .catch(() => ({ title: "", contentHeight: device.height }));

    let chromeHeight = 0;
    if (prepared.framed && !input.hideChrome) {
      chromeHeight = await page
        .evaluate(() => {
          const raw = getComputedStyle(document.documentElement).getPropertyValue("--flamingo-chrome-height");
          const px = Number.parseFloat(raw);
          return Number.isFinite(px) && px > 0 ? Math.ceil(px) : 0;
        })
        .catch(() => 0);
    }

    let captureHeight = device.height;
    let screenshotHeightTruncated = false;
    if (input.fullPage) {
      const desired = Math.max(metrics.contentHeight + chromeHeight, device.height);
      if (desired > MAX_CAPTURE_HEIGHT) {
        captureHeight = MAX_CAPTURE_HEIGHT;
        screenshotHeightTruncated = true;
      } else {
        captureHeight = desired;
      }
    }

    if (captureHeight !== device.height) {
      await page.setViewport({
        width: device.width,
        height: captureHeight,
        deviceScaleFactor: device.deviceScaleFactor,
        isMobile: device.isMobile,
        hasTouch: device.hasTouch,
        isLandscape: device.isLandscape,
      });
      await targetFrame
        .evaluate(
          () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
        )
        .catch(() => {});
    }

    const screenshotBase64 = await page.screenshot({
      type: "png",
      encoding: "base64",
      fullPage: false,
    });

    const truncated: PagePreviewResult["truncated"] =
      consoleTruncated || pageErrorsTruncated || failedRequestsTruncated || screenshotHeightTruncated
        ? {
            ...(consoleTruncated ? { console: true } : {}),
            ...(pageErrorsTruncated ? { pageErrors: true } : {}),
            ...(failedRequestsTruncated ? { failedRequests: true } : {}),
            ...(screenshotHeightTruncated ? { screenshotHeight: true } : {}),
          }
        : undefined;

    return {
      screenshotBase64,
      mimeType: "image/png",
      device: device.device,
      width: device.width,
      height: captureHeight,
      contentHeight: metrics.contentHeight,
      deviceScaleFactor: device.deviceScaleFactor,
      isMobile: device.isMobile,
      hasTouch: device.hasTouch,
      title: metrics.title,
      ...(prepared.routeDisplay !== undefined ? { route: prepared.routeDisplay } : {}),
      ...(prepared.siteUrl !== undefined ? { siteUrl: prepared.siteUrl } : {}),
      ...(status !== undefined ? { status } : {}),
      colorScheme: input.colorScheme,
      console: consoleEntries,
      pageErrors,
      failedRequests,
      ...(prepared.roleInfo ? { role: prepared.roleInfo } : {}),
      ...(truncated ? { truncated } : {}),
    };
  } catch (err) {
    throw mapBrowserError(err);
  } finally {
    if (browserContext) {
      await browserContext.close().catch(() => {});
    }
    if (browser) {
      if (isExternalCdp && typeof browser.disconnect === "function") {
        await browser.disconnect().catch(() => {});
      } else {
        await browser.close().catch(() => {});
      }
    }
  }
}
