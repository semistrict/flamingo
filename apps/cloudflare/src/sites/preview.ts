import type { BrowserContext, HTTPRequest } from "@cloudflare/puppeteer";
import {
  doNames,
  FlamingoError,
  renderSiteThemeHeadMarkup,
  resolvePreviewDevice,
  resolveShellBackgroundCss,
  siteNotFound,
  toFlamingoError,
  type AuthContext,
  type BrowserRoleInfo,
  type OrgOverview,
  type SitePreviewConsoleEntry,
  type SitePreviewFailedRequest,
  type SitePreviewInput,
  type SitePreviewResult,
  type SitePreviewStep,
} from "@flamingo/protocol";
import { assertDatabaseGrant } from "../auth.ts";
import type { Env } from "../env.ts";
import type { SiteVersion } from "../site-files/manifest.ts";
import { injectSandboxBootstrap, renderShell } from "./pages.ts";
import { resolveServedPage } from "./pages/served-page.ts";
import { databaseStub } from "./pages/shared.ts";
import type { OrgThemeState } from "./pages/theme.ts";
import {
  defaultLauncher,
  isNavigationTimeout,
  mapBrowserError,
  resolveBrowserBackend,
  type PreviewBrowserHandle,
  type PreviewBrowserLauncher,
} from "./preview-browser.ts";
import {
  capturePage,
  runPreviewActions,
  setPreviewViewport,
  settleFrame,
  waitForSiteFrame,
  type CaptureTarget,
} from "./preview-capture.ts";
import { mintSitePreviewToken, SITE_PREVIEW_COOKIE } from "./preview-token.ts";
import { mintSandboxToken } from "./sandbox-token.ts";
import { SANDBOX_RESOURCE_HEADERS, sandboxCsp, shellCsp } from "./security.ts";
import { resolveClientCacheVersion, type ShellConfig } from "./shell-config.ts";
import { resolvePreviewAuth, resolveViewerName, shellCachePartition } from "./viewer.ts";

const NAVIGATION_TIMEOUT_MS = 20_000;
export const STANDALONE_PREVIEW_PATH = "/__flamingo/preview";

const MAX_CONSOLE_ENTRIES = 100;
const MAX_PAGE_ERRORS = 50;
const MAX_FAILED_REQUESTS = 50;
const MAX_MESSAGE_CHARS = 1000;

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

function truncateText(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text;
}

/** Normalize a database-relative route (e.g. `"/"`, `"tasks?status=open#top"`). Rejects absolute URLs. */
export function normalizePreviewRoute(rawRoute: string | undefined): {
  routePath: string;
  pathname: string;
  search: string;
  hash: string;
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

function injectStandaloneTheme(html: string, themeMarkup: string): string {
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + themeMarkup + html.slice(head.index + head[0].length);
  const root = /<html(\s[^>]*)?>/i.exec(html);
  if (root) return html.slice(0, root.index + root[0].length) + themeMarkup + html.slice(root.index + root[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  return doctype ? html.slice(0, doctype[0].length) + themeMarkup + html.slice(doctype[0].length) : themeMarkup + html;
}

export async function preparePreview(
  env: Env,
  origin: string,
  auth: AuthContext,
  input: Pick<
    SitePreviewInput,
    "siteId" | "route" | "html" | "colorScheme" | "hideChrome" | "asRoles" | "asUser"
  >,
  opts?: { cookieTtlMs?: number },
): Promise<PreparedPreview> {
  const originUrl = new URL(origin);
  const interceptedHtml = new Map<string, { body: string; headers: Record<string, string> }>();

  const { auth: previewAuth, roleInfo } = await resolvePreviewAuth(env, auth, input.siteId, {
    asRoles: input.asRoles,
    asUser: input.asUser,
  });

  // Mode 3: Standalone inline HTML (no site).
  if (!input.siteId) {
    if (!input.html) {
      throw new FlamingoError("INVALID_QUERY", "Provide 'siteId' or 'html' to preview.");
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

  // Modes 1 & 2: Site-backed hosted site (saved route or draft HTML).
  const databaseId = input.siteId;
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

  // Mode 2: Draft inline HTML rendered inside this site's live Flamingo sandbox.
  if (input.html !== undefined) {
    const orgStub = env.ORG_DO.getByName(doNames.org(auth.orgId));
    const [overview, { record: themeRecord, version: themeVersion }, version] = (await Promise.all([
      orgStub.getOverview(auth),
      orgStub.getOrgThemeState(),
      databaseStub(env, auth.orgId, databaseId).liveSiteVersion(),
    ])) as [OrgOverview, OrgThemeState, SiteVersion | null];
    const dbMeta = overview.sites.find((d) => d.id === databaseId);
    if (!dbMeta) {
      throw siteNotFound(databaseId);
    }
    const sandboxBase = `/sandbox/${await mintSandboxToken(env, {
      orgId: auth.orgId,
      databaseId,
      version,
      siteName: dbMeta.name,
      themeVersion,
    })}`;
    const sandboxPathname = `${sandboxBase}${route.pathname}`;
    const sandboxUrl = `${sandboxPathname}${route.search}`;
    const apiBase = `/v1/orgs/${encodeURIComponent(auth.orgId)}/sites/${encodeURIComponent(databaseId)}`;
    const viewerName = await resolveViewerName(env, previewAuth);
    const cachePartition = shellCachePartition(previewAuth);
    const config: ShellConfig = {
      orgId: auth.orgId,
      databaseId,
      databaseName: dbMeta.name,
      viewer: { uid: previewAuth.uid!, name: viewerName, principalType: previewAuth.principalType },
      viewerIsOwner: roleInfo.isOwner,
      chrome: !input.hideChrome,
      ...(cachePartition ? { cachePartition } : {}),
      cacheVersion: resolveClientCacheVersion(env),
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

  // Mode 1: Saved site route — pre-check page & permissions before launching Chromium.
  let resolved;
  try {
    resolved = await resolveServedPage(env, previewAuth, { orgId: auth.orgId, databaseId }, route.routePath);
  } catch (err) {
    throw toFlamingoError(err);
  }
  if (!resolved) {
    throw new FlamingoError("NOT_FOUND", `No page matches route '${route.display}' in site '${databaseId}'.`, {
      hint: "Deploy your site (`npx @semistrict/flamingo deploy` or `git push`), or pass 'html' to preview unsaved HTML.",
    });
  }
  if (!resolved.contentType.toLowerCase().includes("text/html")) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Route '${route.display}' serves '${resolved.contentType}', not HTML.`,
      { hint: "Pass an HTML route (such as '/') to site_preview." },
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
 * Render a deployed site route or inline HTML in the configured browser backend
 * (`env.BROWSER`, `env.BROWSER_CDP`, or `env.BROWSER_CDP_URL`), returning a PNG screenshot
 * plus layout and console/error diagnostics.
 */
export async function previewPage(
  env: Env,
  origin: string,
  auth: AuthContext,
  input: SitePreviewInput,
  launcher: PreviewBrowserLauncher = defaultLauncher,
): Promise<SitePreviewResult> {
  // Always validate route, permissions, and page existence before checking/launching Chromium.
  const prepared = await preparePreview(env, origin, auth, input);
  const backend = resolveBrowserBackend(env);

  const originUrl = new URL(origin);
  const device = resolvePreviewDevice(input);

  const consoleEntries: SitePreviewConsoleEntry[] = [];
  const pageErrors: string[] = [];
  const failedRequests: SitePreviewFailedRequest[] = [];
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
  const pushFailedRequest = (entry: SitePreviewFailedRequest) => {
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
  let browserContext: BrowserContext | null = null;
  try {
    browser = await launcher(backend.binding);
    const opened = await backend.openPreviewPage(browser);
    browserContext = opened.context;
    const page = opened.page;

    if (device.userAgent) {
      await page.setUserAgent(device.userAgent);
    }
    await setPreviewViewport(page, device);
    await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: input.colorScheme }]);
    // A screenshot shows the next page, not how one fades into the other. In a sandboxed frame it also crashes Chromium's headless shell.
    await page.evaluateOnNewDocument("delete Document.prototype.startViewTransition");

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

      // A tab icon is in no screenshot, and a server without one is not the page's problem.
      if (pathname && /^\/favicon[^/]*$/.test(pathname) && req.method() === "GET") {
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
        reason: "Blocked by Flamingo sandbox: import the site's own files or 'flamingo/react', load Google Fonts from /fonts/, and call outside APIs with site.fetch(). For npm packages, run 'npx @semistrict/flamingo eject'.",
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
    const target: CaptureTarget = {
      page,
      frame: targetFrame,
      device,
      fullPage: input.fullPage,
      withChrome: prepared.framed && !input.hideChrome,
    };
    let steps: SitePreviewStep[] = [];
    if (input.actions && input.actions.length > 0) {
      const settleMs = Math.min(input.waitMs, 500);
      steps = await runPreviewActions(target, input.actions, settleMs);
      await settleFrame(targetFrame, settleMs);
    }
    const capture = await capturePage(target);

    const truncated: SitePreviewResult["truncated"] =
      consoleTruncated || pageErrorsTruncated || failedRequestsTruncated || capture.heightTruncated
        ? {
            ...(consoleTruncated ? { console: true } : {}),
            ...(pageErrorsTruncated ? { pageErrors: true } : {}),
            ...(failedRequestsTruncated ? { failedRequests: true } : {}),
            ...(capture.heightTruncated ? { screenshotHeight: true } : {}),
          }
        : undefined;

    return {
      screenshotBase64: capture.screenshotBase64,
      mimeType: "image/png",
      device: device.device,
      width: device.width,
      height: capture.height,
      contentHeight: capture.contentHeight,
      deviceScaleFactor: device.deviceScaleFactor,
      isMobile: device.isMobile,
      hasTouch: device.hasTouch,
      title: capture.title,
      ...(prepared.routeDisplay !== undefined ? { route: prepared.routeDisplay } : {}),
      ...(prepared.siteUrl !== undefined ? { siteUrl: prepared.siteUrl } : {}),
      ...(status !== undefined ? { status } : {}),
      colorScheme: input.colorScheme,
      console: consoleEntries,
      pageErrors,
      failedRequests,
      ...(prepared.roleInfo ? { role: prepared.roleInfo } : {}),
      ...(steps.length > 0 ? { steps } : {}),
      ...(truncated ? { truncated } : {}),
    };
  } catch (err) {
    throw mapBrowserError(err);
  } finally {
    await backend.closeContext(browserContext);
    await backend.closeBrowser(browser);
  }
}
