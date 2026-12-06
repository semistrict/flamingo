import puppeteer, { type Browser, type BrowserWorker, type Frame, type HTTPRequest, type Page } from "@cloudflare/puppeteer";
import {
  doNames,
  FlamingoError,
  renderSiteThemeHeadMarkup,
  resolvePreviewDevice,
  resolveShellBackgroundCss,
  toFlamingoError,
  type AuthContext,
  type OrgThemeRecord,
  type PagePreviewConsoleEntry,
  type PagePreviewFailedRequest,
  type PagePreviewInput,
  type PagePreviewResult,
  type TenantOverview,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { assertDatabaseGrant, resolveAuthContext } from "../auth.ts";
import { injectSandboxBootstrap, renderShell } from "./pages.ts";
import { mintSitePreviewToken, SITE_PREVIEW_COOKIE } from "./preview-token.ts";
import { mintSandboxToken } from "./sandbox-token.ts";
import { SANDBOX_RESOURCE_HEADERS, sandboxCsp, shellCsp } from "./security.ts";
import { SITE_FRAME_ELEMENT_ID, type ShellConfig } from "./shell-config.ts";

const MAX_CAPTURE_HEIGHT = 4000;
const NAVIGATION_TIMEOUT_MS = 20_000;
const FRAME_WAIT_TIMEOUT_MS = 10_000;
const FONTS_WAIT_TIMEOUT_MS = 2_000;
const MAX_CONSOLE_ENTRIES = 100;
const MAX_PAGE_ERRORS = 50;
const MAX_FAILED_REQUESTS = 50;
const MAX_MESSAGE_CHARS = 1000;
const STANDALONE_PREVIEW_PATH = "/__flamingo/preview";

/** Minimal browser launcher seam so unit tests can drive `previewPage` without live Chromium. */
export type PreviewBrowserLauncher = (binding: BrowserWorker) => Promise<Pick<Browser, "newPage" | "close">>;

const defaultLauncher: PreviewBrowserLauncher = (binding) => puppeteer.launch(binding);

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
  return rawUrl.replace(/\/sandbox\/[^/?#]+/g, "/sandbox/<redacted>");
}

function truncateText(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text;
}

function isAllowedRequestUrl(rawUrl: string, originUrl: URL, r2Host: string | null): boolean {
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
    if (r2Host && u.protocol === "https:" && u.host === r2Host) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isNavigationTimeout(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "TimeoutError" || /timed out/i.test(err.message);
}

function mapBrowserError(err: unknown): FlamingoError {
  if (err instanceof FlamingoError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (/\b429\b|rate limit|browser time limit|too many/i.test(message)) {
    return new FlamingoError("RATE_LIMITED", `Cloudflare Browser Rendering rate limit reached: ${message}`, {
      hint: "Wait a moment and retry pages_preview.",
      cause: err,
    });
  }
  return new FlamingoError("UPSTREAM_UNAVAILABLE", `Page preview failed in Cloudflare Browser Rendering: ${message}`, {
    hint: "Verify the BROWSER binding is enabled on the Worker and retry.",
    cause: err,
  });
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function waitForSiteFrame(page: Page, sandboxBase: string | null, origin: string): Promise<Frame> {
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

async function settleFrame(frame: Frame, waitMs: number): Promise<void> {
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

interface PreparedPreview {
  mode: "saved" | "draft" | "standalone";
  targetUrl: string;
  framed: boolean;
  routeDisplay?: string;
  siteUrl?: string;
  as?: "caller" | "anonymous";
  previewCookieToken?: string;
  sandboxBase?: string;
  /** Intercepted document responses keyed by `pathname` (for draft & standalone HTML modes). */
  interceptedHtml: Map<string, { body: string; headers: Record<string, string> }>;
}

async function preparePreview(
  env: Env,
  origin: string,
  auth: AuthContext,
  input: PagePreviewInput,
): Promise<PreparedPreview> {
  const originUrl = new URL(origin);
  const interceptedHtml = new Map<string, { body: string; headers: Record<string, string> }>();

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
        "Content-Security-Policy": sandboxCsp(env),
      },
    });
    return {
      mode: "standalone",
      targetUrl: `${origin}${STANDALONE_PREVIEW_PATH}`,
      framed: false,
      interceptedHtml,
    };
  }

  // Modes 1 & 2: Database-backed hosted site (saved route or draft HTML).
  const databaseId = input.databaseId;
  assertDatabaseGrant(auth, databaseId);
  const route = normalizePreviewRoute(input.route);

  const previewAuth: AuthContext =
    input.as === "anonymous"
      ? await resolveAuthContext(env, {
          tenantId: auth.tenantId,
          databaseId,
          token: null,
          allowAnonymous: true,
        })
      : auth;

  const siteBase = `/sites/${encodeURIComponent(auth.tenantId)}/${encodeURIComponent(databaseId)}`;
  const siteUrl = `${origin}${siteBase}${route.display}`;
  const previewCookieToken = await mintSitePreviewToken(env, {
    tenantId: auth.tenantId,
    databaseId,
    auth: previewAuth,
    hideChrome: input.hideChrome,
  });

  // Mode 2: Draft inline HTML rendered inside this database's live Flamingo sandbox.
  if (input.html !== undefined) {
    const orgStub = env.ORG_DO.getByName(doNames.org(auth.tenantId));
    const [overview, themeRecord] = (await Promise.all([
      orgStub.getOverview(),
      orgStub.getOrgTheme(),
    ])) as [TenantOverview, OrgThemeRecord | null];
    const dbMeta = overview.databases.find((d) => d.id === databaseId);
    if (!dbMeta) {
      throw new FlamingoError("NOT_FOUND", `Database '${databaseId}' not found.`, {
        hint: "Discover accessible databases with org_overview.",
      });
    }
    const sandboxBase = `/sandbox/${await mintSandboxToken(env, previewAuth, databaseId)}`;
    const sandboxPathname = `${sandboxBase}${route.pathname}`;
    const sandboxUrl = `${sandboxPathname}${route.search}`;
    const apiBase = `/v1/tenants/${encodeURIComponent(auth.tenantId)}/dbs/${encodeURIComponent(databaseId)}`;
    const config: ShellConfig = {
      tenantId: auth.tenantId,
      databaseId,
      databaseName: dbMeta.name,
      viewer:
        previewAuth.principalType === "anonymous"
          ? { uid: null, name: null, principalType: "anonymous" }
          : { uid: previewAuth.uid, name: null, principalType: previewAuth.principalType },
      chrome: !input.hideChrome,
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
        "Content-Security-Policy": shellCsp(originUrl, env),
        "X-Content-Type-Options": "nosniff",
      },
    });
    interceptedHtml.set(sandboxPathname, {
      body: injectSandboxBootstrap(input.html, { siteBase, sandboxBase }, themeMarkup),
      headers: {
        ...SANDBOX_RESOURCE_HEADERS,
        "Content-Security-Policy": sandboxCsp(env),
      },
    });
    return {
      mode: "draft",
      targetUrl: siteUrl,
      framed: true,
      routeDisplay: route.display,
      siteUrl,
      as: input.as,
      previewCookieToken,
      sandboxBase,
      interceptedHtml,
    };
  }

  // Mode 1: Saved `flamingo:pages` route — pre-check page & permissions before launching Chromium.
  const dbStub = env.DATABASE_DO.getByName(doNames.database(auth.tenantId, databaseId));
  let resolved;
  try {
    resolved = await dbStub.resolveSitePage(previewAuth, route.routePath);
  } catch (err) {
    const flg = toFlamingoError(err);
    if (flg.code === "RULE_DENIED" && input.as === "anonymous") {
      throw new FlamingoError("RULE_DENIED", `Anonymous visitors cannot view '${route.display}' in '${databaseId}'.`, {
        details: flg.details,
        hint: "Add `match /flamingo:pages/{pageId} { allow read: if true; }` to publish publicly, or call pages_preview with as='caller'.",
      });
    }
    throw flg;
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
    routeDisplay: route.display,
    siteUrl,
    as: input.as,
    previewCookieToken,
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

  if (!env.BROWSER) {
    throw new FlamingoError(
      "UPSTREAM_UNAVAILABLE",
      "Cloudflare Browser Rendering (BROWSER binding) is not configured on this Worker.",
      {
        hint: "Add `BROWSER: bindings.browser()` in apps/cloudflare/cloudflare.config.ts and deploy with Browser Rendering enabled.",
      },
    );
  }

  const originUrl = new URL(origin);
  const r2Host = env.R2_ACCOUNT_ID ? `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : null;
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

  let browser: Pick<Browser, "newPage" | "close"> | undefined;
  try {
    browser = await launcher(env.BROWSER);
    const page = await browser.newPage();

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

      if (isAllowedRequestUrl(reqUrl, originUrl, r2Host)) {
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
      ...(prepared.as !== undefined ? { as: prepared.as } : {}),
      console: consoleEntries,
      pageErrors,
      failedRequests,
      ...(truncated ? { truncated } : {}),
    };
  } catch (err) {
    throw mapBrowserError(err);
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}
