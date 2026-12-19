import type { BrowserContext, Frame, HTTPRequest } from "@cloudflare/puppeteer";
import {
  resolvePreviewDevice,
  type AuthContext,
  type PagePreviewAction,
  type PagePreviewConsoleEntry,
  type PagePreviewFailedRequest,
  type PagePreviewInput,
  type PagePreviewResult,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import {
  defaultLauncher,
  resolveBrowserBackend,
  type PreviewBrowserHandle,
  type PreviewBrowserLauncher,
} from "./browser-session/backend.ts";
import { sleep } from "./browser-session/connector.ts";
import {
  isAllowedRequestUrl,
  isNavigationTimeout,
  mapBrowserError,
  MAX_CAPTURE_HEIGHT,
  NAVIGATION_TIMEOUT_MS,
  preparePreview,
  sanitizeDiagnosticUrl,
  settleFrame,
  waitForSiteFrame,
} from "./browser-session/prepare.ts";
import { SITE_PREVIEW_COOKIE } from "./preview-token.ts";

export {
  createCdpBrowserWorker,
  normalizeBoundCdpUrl,
  resolveBrowserBackend,
  resolveCdpWebSocketHttpUrl,
  type BrowserBackendAdapter,
  type BrowserBackendKind,
  type PreviewBrowserHandle,
  type PreviewBrowserLauncher,
} from "./browser-session/backend.ts";
export {
  isAllowedRequestUrl,
  isNavigationTimeout,
  mapBrowserError,
  MAX_CAPTURE_HEIGHT,
  NAVIGATION_TIMEOUT_MS,
  normalizePreviewRoute,
  preparePreview,
  sanitizeDiagnosticUrl,
  settleFrame,
  STANDALONE_PREVIEW_PATH,
  waitForSiteFrame,
  type PreparedPreview,
} from "./browser-session/prepare.ts";

const MAX_CONSOLE_ENTRIES = 100;
const MAX_PAGE_ERRORS = 50;
const MAX_FAILED_REQUESTS = 50;
const MAX_MESSAGE_CHARS = 1000;

function truncateText(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text;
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

/**
 * Render a saved `flamingo:pages` route or inline HTML in the configured browser backend
 * (`env.BROWSER`, `env.BROWSER_CDP`, or `env.BROWSER_CDP_URL`), returning a PNG screenshot
 * plus layout and console/error diagnostics.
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
  const backend = resolveBrowserBackend(env);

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
  let browserContext: BrowserContext | null = null;
  try {
    browser = await launcher(backend.binding);
    const opened = await backend.openPreviewPage(browser);
    browserContext = opened.context;
    const page = opened.page;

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
    await backend.closeContext(browserContext);
    await backend.closeBrowser(browser);
  }
}
