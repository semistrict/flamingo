import type { Browser, BrowserContext, Dialog, HTTPRequest, Page } from "@cloudflare/puppeteer";
import { FlamingoError, type BrowserDialogEvent, type PreviewDeviceProfile } from "@flamingo/protocol";
import type { PreviewBrowserSessionState, PreviewBrowserTabState } from "../browser-session-types.ts";
import { isAllowedRequestUrl } from "../preview.ts";
import { TAB_NAME_PREFIX } from "./connector.ts";
import { appendConsole, appendNetwork, appendPageError, consoleTypeToLevel } from "./tab-state.ts";

export function getPageTargetId(page: Page): string | undefined {
  try {
    const target = page.target?.() as { id?: string; _targetId?: string } | undefined;
    return target?.id ?? target?._targetId;
  } catch {
    return undefined;
  }
}

export async function createIsolatedTabPage(
  browser: Browser,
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

export async function resolveTabContextAndPage(
  browser: Browser,
  state: PreviewBrowserSessionState,
  tab: PreviewBrowserTabState,
): Promise<{ context: BrowserContext | null; page: Page | null }> {
  const ctxId = tab.browserContextId ?? state.browserContextId;
  let context: BrowserContext | null = null;
  let pages: Page[];
  if (ctxId) {
    const contexts = typeof browser.browserContexts === "function" ? browser.browserContexts() : [];
    context = contexts.find((c) => c.id === ctxId) ?? null;
    if (!context) {
      throw new FlamingoError(
        "NOT_FOUND",
        "Preview browser session is no longer active (browser context closed or restarted).",
        { hint: "Call browser_navigate to start a new preview browser session." },
      );
    }
    pages = await context.pages();
  } else {
    pages = typeof browser.pages === "function" ? await browser.pages() : [];
  }
  const page = await resolveTabPage(pages, tab);
  return { context, page };
}

export async function resolveTabPage(pages: Page[], tab: PreviewBrowserTabState): Promise<Page | null> {
  if (tab.targetId) {
    const byTarget = pages.find((p) => getPageTargetId(p) === tab.targetId);
    if (byTarget) return byTarget;
  }
  for (const p of pages) {
    const name = await p.evaluate(() => window.name).catch(() => "");
    if (name === `${TAB_NAME_PREFIX}${tab.tabId}`) return p;
  }
  return null;
}

export async function applyPageEmulation(
  page: Page,
  device: PreviewDeviceProfile,
  colorScheme: "dark" | "light",
): Promise<void> {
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
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: colorScheme }]);
}

/**
 * Restore viewport, DPR, touch, media features, and user agent directly via CDP without
 * triggering Puppeteer's `setViewport` reload (or the default 800x600 viewport reset on reconnect).
 */
export async function restoreEmulationViaCdp(
  page: Page,
  device: PreviewDeviceProfile,
  colorScheme: "dark" | "light",
): Promise<boolean> {
  if (typeof page.createCDPSession !== "function") {
    return false;
  }
  const client = await page.createCDPSession();
  try {
    await client.send("Emulation.setDeviceMetricsOverride", {
      width: device.width,
      height: device.height,
      deviceScaleFactor: device.deviceScaleFactor,
      mobile: device.isMobile,
      screenOrientation: device.isLandscape
        ? { type: "landscapePrimary", angle: 90 }
        : { type: "portraitPrimary", angle: 0 },
    });
    await client.send("Emulation.setTouchEmulationEnabled", {
      enabled: device.hasTouch,
      maxTouchPoints: device.hasTouch ? 5 : 1,
    });
    await client.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: colorScheme }],
    });
    if (device.userAgent) {
      await client.send("Network.setUserAgentOverride", { userAgent: device.userAgent });
    }
    return true;
  } finally {
    await client.detach().catch(() => {});
  }
}

export interface AttachedTurnHooks {
  turnDialogs: BrowserDialogEvent[];
  detach(): void;
}

export async function attachTurnHooks(
  page: Page,
  originUrl: URL,
  tab: PreviewBrowserTabState,
  interceptedHtml?: Map<string, { body: string; headers: Record<string, string> }>,
): Promise<AttachedTurnHooks> {
  const turnDialogs: BrowserDialogEvent[] = [];
  const blockedByInterceptor = new WeakSet<HTTPRequest>();
  const blockedKeys = new Set<string>();

  const onConsole = (msg: { type(): string; text(): string }) => {
    const type = msg.type();
    appendConsole(tab, {
      level: consoleTypeToLevel(type),
      type,
      text: msg.text(),
      timestamp: Date.now(),
    });
  };

  const onPageError = (err: unknown) => {
    const text = err instanceof Error ? err.message : String(err);
    appendPageError(tab, text);
    appendConsole(tab, {
      level: "error",
      type: "pageerror",
      text,
      timestamp: Date.now(),
    });
  };

  const onRequestFailed = (req: HTTPRequest) => {
    const errorText = req.failure()?.errorText ?? "request failed";
    if (
      blockedByInterceptor.has(req) ||
      (errorText === "net::ERR_BLOCKED_BY_CLIENT" && blockedKeys.has(`${req.method()} ${req.url()}`))
    ) {
      return;
    }
    appendNetwork(tab, {
      method: req.method(),
      url: req.url(),
      resourceType: req.resourceType(),
      failure: errorText,
      timestamp: Date.now(),
    });
  };

  const onResponse = (res: {
    url(): string;
    status(): number;
    statusText(): string;
    request(): { method(): string; resourceType(): string };
  }) => {
    appendNetwork(tab, {
      method: res.request().method(),
      url: res.url(),
      resourceType: res.request().resourceType(),
      status: res.status(),
      statusText: res.statusText() || `HTTP ${res.status()}`,
      timestamp: Date.now(),
    });
  };

  const onDialog = (dialog: Dialog) => {
    const policy = tab.dialogPolicy;
    tab.dialogPolicy = undefined;
    const dialogType = dialog.type();
    const message = dialog.message();
    const defaultValue = dialog.defaultValue() || undefined;
    const autoHandled = !policy;
    const accept = policy ? policy.accept : dialogType === "alert";
    const promptText = policy?.promptText;

    turnDialogs.push({
      type: dialogType,
      message,
      ...(defaultValue ? { defaultValue } : {}),
      action: accept ? "accepted" : "dismissed",
      ...(promptText !== undefined ? { promptText } : {}),
      autoHandled,
    });

    if (accept) {
      void dialog.accept(promptText).catch(() => {});
    } else {
      void dialog.dismiss().catch(() => {});
    }
  };

  const onRequest = (req: HTTPRequest) => {
    if (req.isInterceptResolutionHandled()) return;
    const reqUrl = req.url();
    let pathname: string | null = null;
    try {
      const parsed = new URL(reqUrl);
      if (parsed.origin === originUrl.origin) pathname = parsed.pathname;
    } catch {
      // non-URL
    }

    if (pathname === "/favicon.ico" && req.method() === "GET") {
      void req.respond({ status: 204, body: "" }).catch(() => {});
      return;
    }

    if (interceptedHtml && pathname && req.method() === "GET" && req.resourceType() === "document") {
      const synthetic = interceptedHtml.get(pathname);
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
    appendNetwork(tab, {
      method: req.method(),
      url: reqUrl,
      resourceType: req.resourceType(),
      failure:
        "Blocked by Flamingo sandbox: use /npm/ for packages, /fonts/ for Google Fonts, or site.fetch() for outside APIs.",
      blocked: true,
      timestamp: Date.now(),
    });
    void req.abort("blockedbyclient").catch(() => {});
  };

  page.on("console", onConsole);
  page.on("pageerror", onPageError);
  page.on("requestfailed", onRequestFailed);
  page.on("response", onResponse);
  page.on("dialog", onDialog);

  if (typeof page.setRequestInterception === "function") {
    await page.setRequestInterception(true);
    page.on("request", onRequest);
  }

  return {
    turnDialogs,
    detach() {
      if (typeof page.off === "function") {
        page.off("console", onConsole);
        page.off("pageerror", onPageError);
        page.off("requestfailed", onRequestFailed);
        page.off("response", onResponse);
        page.off("dialog", onDialog);
        page.off("request", onRequest);
      }
    },
  };
}
