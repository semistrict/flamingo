import { PAGE_EVAL_HINT } from "./page-expression.ts";
import puppeteer, {
  type Browser,
  type BrowserContext,
  type BrowserWorker,
  type Dialog,
  type ElementHandle,
  type Frame,
  type HTTPRequest,
  type KeyInput,
  type Page,
} from "@cloudflare/puppeteer";
import {
  createId,
  doNames,
  FlamingoError,
  resolvePreviewDevice,
  type AuthContext,
  type BrowserClickInput,
  type BrowserCloseResult,
  type BrowserConsoleEntry,
  type BrowserConsoleLevel,
  type BrowserConsoleMessagesInput,
  type BrowserConsoleResult,
  type BrowserDialogEvent,
  type BrowserDialogResult,
  type BrowserDragInput,
  type BrowserEvaluateInput,
  type BrowserEvaluateResult,
  type BrowserFileUploadInput,
  type BrowserFillFormInput,
  type BrowserHandleDialogInput,
  type BrowserHoverInput,
  type BrowserKeyModifier,
  type BrowserMouseClickInput,
  type BrowserMouseDragInput,
  type BrowserMouseMoveInput,
  type BrowserNavigateInput,
  type BrowserNetworkEntry,
  type BrowserNetworkRequestsInput,
  type BrowserNetworkResult,
  type BrowserPressKeyInput,
  type BrowserResizeInput,
  type BrowserRoleInfo,
  type BrowserScreenshotResult,
  type BrowserSelectOptionInput,
  type BrowserSessionInput,
  type BrowserSetRoleInput,
  type BrowserSnapshotInput,
  type BrowserSnapshotResult,
  type BrowserTabsInput,
  type BrowserTabsResult,
  type BrowserTabSummary,
  type BrowserTakeScreenshotInput,
  type BrowserTypeInput,
  type BrowserWaitForInput,
  type PreviewDeviceProfile,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import type {
  FlamingoPreviewRuntimeContract as FlamingoPreviewRuntime,
  PreviewBrowserDisposableHandle,
  PreviewBrowserHistoryEntry,
  PreviewBrowserRoleOverride,
  PreviewBrowserSessionState,
  PreviewBrowserTabState,
  PreviewRuntimeConsoleItem,
  PreviewRuntimeResult,
  PreviewRuntimeSnapshotOutput,
} from "./browser-session-types.ts";
import {
  MAX_PREVIEW_DRAFT_HTML_BYTES,
  MAX_PREVIEW_TAB_ROW_BYTES,
  MAX_TABS_PER_PREVIEW_SESSION,
} from "../dos/member-do.ts";
import {
  isAllowedRequestUrl,
  isNavigationTimeout,
  mapBrowserError,
  MAX_CAPTURE_HEIGHT,
  NAVIGATION_TIMEOUT_MS,
  normalizePreviewRoute,
  preparePreview,
  resolveBrowserBinding,
  sanitizeDiagnosticUrl,
  settleFrame,
  STANDALONE_PREVIEW_PATH,
  type PreparedPreview,
} from "./preview.ts";
import { PREVIEW_RUNTIME_JS } from "./preview-runtime-bundle.ts";
import { mintSitePreviewToken, SITE_PREVIEW_COOKIE } from "./preview-token.ts";
import { SITE_FRAME_ELEMENT_ID } from "./shell-config.ts";
import { filterAriaSnapshot } from "./snapshot-filter.ts";
import { resolvePreviewAuth } from "./viewer.ts";

/** Keep remote Cloudflare Browser Rendering sessions alive for 10 minutes of inactivity. */
export const PREVIEW_SESSION_KEEP_ALIVE_MS = 10 * 60 * 1000;
const ACTION_SETTLE_MS = 120;
const FRAME_WAIT_TIMEOUT_MS = 10_000;
const WAIT_FOR_TIMEOUT_MS = 15_000;
const MAX_STORED_CONSOLE = 200;
const MAX_STORED_PAGE_ERRORS = 100;
const MAX_STORED_NETWORK = 200;
const MAX_TAB_HISTORY = 16;
const MAX_MESSAGE_CHARS = 1000;
const EXPECTED_PREVIEW_RUNTIME_VERSION = 3;
const SITE_URL_RE = /^\/sites\/([^/]+)\/([^/]+)(?:\/(.*))?$/;
const TAB_NAME_PREFIX = "__flgp:";
const utf8Encoder = new TextEncoder();

const CONSOLE_LEVEL_RANK: Record<BrowserConsoleLevel, number> = {
  error: 0,
  warning: 1,
  info: 2,
  debug: 3,
};

/** Connector seam so tests can drive stateful preview sessions without live Chromium. */
export interface PreviewBrowserConnector {
  acquireAndConnect(
    binding: BrowserWorker,
    options: { keepAliveMs: number; isExternalCdp: boolean; allowedDomains?: string[] },
  ): Promise<{ browser: Browser; cdpSessionId?: string }>;
  reconnect(
    binding: BrowserWorker,
    options: { cdpSessionId?: string; isExternalCdp: boolean },
  ): Promise<Browser>;
}

const defaultConnector: PreviewBrowserConnector = {
  async acquireAndConnect(binding, options) {
    if (options.isExternalCdp) {
      const browser = await puppeteer.launch(binding);
      return { browser };
    }
    const acquired = await puppeteer.acquire(binding, {
      keep_alive: options.keepAliveMs,
      ...(options.allowedDomains && options.allowedDomains.length > 0
        ? { guardrails: { allowedDomains: options.allowedDomains } }
        : {}),
    });
    const browser = await puppeteer.connect(binding, acquired.sessionId);
    return { browser, cdpSessionId: acquired.sessionId };
  },
  async reconnect(binding, options) {
    if (options.isExternalCdp) {
      return puppeteer.launch(binding);
    }
    if (!options.cdpSessionId) {
      throw new FlamingoError("NOT_FOUND", "Preview browser session has no remote session ID.", {
        hint: "Call browser_navigate to start a new preview browser session.",
      });
    }
    return puppeteer.connect(binding, options.cdpSessionId);
  },
};

function truncate(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text;
}

function consoleTypeToLevel(type: string): BrowserConsoleLevel {
  const t = type.toLowerCase();
  if (t === "error" || t === "assert" || t === "pageerror") return "error";
  if (t === "warning" || t === "warn") return "warning";
  if (t === "debug" || t === "trace" || t === "verbose") return "debug";
  return "info";
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function memberStub(env: Env, auth: AuthContext) {
  if (!auth.uid) {
    throw new FlamingoError("UNAUTHENTICATED", "Sign in to use interactive preview browser tools.");
  }
  return env.MEMBER_DO.getByName(doNames.member(auth.orgId, auth.uid));
}

function defaultRoleInfo(auth: AuthContext): BrowserRoleInfo {
  return {
    simulated: false,
    uid: auth.uid,
    displayName:
      (typeof auth.claims?.name === "string" && auth.claims.name.trim()) ||
      (typeof auth.claims?.preferred_username === "string" && auth.claims.preferred_username.trim()) ||
      auth.agent?.name ||
      null,
    principalType: auth.principalType,
    roles: [...new Set([...(auth.member?.roles ?? []), ...(auth.dbRoles ?? [])])],
    isOwner: false,
  };
}

function buildTabSummaries(state: PreviewBrowserSessionState): BrowserTabSummary[] {
  return state.tabs.map((tab, index) => ({
    index,
    active: index === state.activeTabIndex,
    title: tab.title,
    url: tab.url,
    ...(tab.databaseId ? { databaseId: tab.databaseId } : {}),
    ...(tab.route ? { route: tab.route } : {}),
    mode: tab.mode,
    ...(tab.roleInfo ? { role: tab.roleInfo } : {}),
  }));
}

function consoleSummaryOf(tab: PreviewBrowserTabState): { total: number; errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const m of tab.consoleMessages) {
    if (m.level === "error") errors += 1;
    else if (m.level === "warning") warnings += 1;
  }
  return { total: tab.consoleMessages.length, errors, warnings };
}

function appendConsole(tab: PreviewBrowserTabState, entry: BrowserConsoleEntry): void {
  const prev = tab.consoleMessages[tab.consoleMessages.length - 1];
  if (prev && prev.type === entry.type && prev.text === entry.text && Math.abs(entry.timestamp - prev.timestamp) < 250) {
    return;
  }
  tab.consoleMessages.push({
    ...entry,
    text: truncate(sanitizeDiagnosticUrl(entry.text)),
  });
  if (tab.consoleMessages.length > MAX_STORED_CONSOLE) {
    tab.consoleMessages.splice(0, tab.consoleMessages.length - MAX_STORED_CONSOLE);
  }
}

function appendPageError(tab: PreviewBrowserTabState, message: string): void {
  const clean = truncate(sanitizeDiagnosticUrl(message));
  const prev = tab.pageErrors[tab.pageErrors.length - 1];
  if (prev === clean) return;
  tab.pageErrors.push(clean);
  if (tab.pageErrors.length > MAX_STORED_PAGE_ERRORS) {
    tab.pageErrors.splice(0, tab.pageErrors.length - MAX_STORED_PAGE_ERRORS);
  }
}

function appendNetwork(tab: PreviewBrowserTabState, entry: BrowserNetworkEntry): void {
  tab.networkRequests.push({
    ...entry,
    url: sanitizeDiagnosticUrl(entry.url),
    ...(entry.failure ? { failure: truncate(entry.failure) } : {}),
  });
  if (tab.networkRequests.length > MAX_STORED_NETWORK) {
    tab.networkRequests.splice(0, tab.networkRequests.length - MAX_STORED_NETWORK);
  }
}

function validateDraftHtmlSize(html: string | undefined): void {
  if (html === undefined) return;
  const bytes = utf8Encoder.encode(html).byteLength;
  if (bytes > MAX_PREVIEW_DRAFT_HTML_BYTES) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Inline HTML (${bytes} bytes) exceeds the ${MAX_PREVIEW_DRAFT_HTML_BYTES}-byte preview limit.`,
      { hint: "Reduce inline HTML size or save large assets to flamingo:pages / R2." },
    );
  }
}

function isPermanentSessionGoneError(err: unknown): boolean {
  if (err instanceof FlamingoError) {
    return err.code === "NOT_FOUND";
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b(429|409|502|503|504)\b|rate limit|too many|already connected|in use|timed out|timeout|econnrefused/i.test(msg)) {
    return false;
  }
  return /\b404\b|session.*not found|no such session|unknown session|invalid session|target closed|session closed|browser context.*closed|no longer active/i.test(
    msg,
  );
}

function recordTabHistory(tab: PreviewBrowserTabState, entry: PreviewBrowserHistoryEntry): void {
  const list = tab.history ? [...tab.history] : [];
  const curIdx = typeof tab.historyIndex === "number" ? tab.historyIndex : list.length - 1;
  const truncated = curIdx >= 0 ? list.slice(0, curIdx + 1) : [];
  truncated.push(entry);
  while (truncated.length > MAX_TAB_HISTORY) {
    truncated.shift();
  }
  tab.history = truncated;
  tab.historyIndex = truncated.length - 1;

  // Keep total encoded tab row safely below MemberDO's MAX_PREVIEW_TAB_ROW_BYTES ceiling
  // by stripping draftHtml from oldest non-current history entries first, then trimming oldest history.
  const tabRowBytes = () => utf8Encoder.encode(JSON.stringify(tab)).byteLength;
  for (let i = 0; i < truncated.length - 1 && tabRowBytes() > MAX_PREVIEW_TAB_ROW_BYTES; i += 1) {
    if (truncated[i]!.draftHtml !== undefined) {
      const { draftHtml: _drop, ...rest } = truncated[i]!;
      truncated[i] = rest;
    }
  }
  while (truncated.length > 1 && tabRowBytes() > MAX_PREVIEW_TAB_ROW_BYTES) {
    truncated.shift();
    tab.historyIndex = truncated.length - 1;
  }
  // If current entry duplicates tab.draftHtml and still exceeds the row cap, avoid storing it twice.
  if (truncated.length > 0 && truncated[truncated.length - 1]!.draftHtml !== undefined && tabRowBytes() > MAX_PREVIEW_TAB_ROW_BYTES) {
    const { draftHtml: _drop, ...rest } = truncated[truncated.length - 1]!;
    truncated[truncated.length - 1] = rest;
  }
}

function parseNavigateTarget(
  origin: string,
  auth: AuthContext,
  input: Pick<BrowserNavigateInput, "databaseId" | "route" | "html" | "url">,
  currentTab?: PreviewBrowserTabState,
): { databaseId?: string; route?: string; html?: string } {
  if (input.databaseId || input.html !== undefined) {
    let route = input.route;
    if (input.url) {
      const parsed = parseSiteUrlOrRelative(origin, auth, input.url, input.databaseId);
      if (input.databaseId && parsed.explicitDatabaseId && parsed.databaseId !== input.databaseId) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Conflicting databaseId '${input.databaseId}' and site URL database '${parsed.databaseId}'.`,
          { hint: "Pass matching databaseId and url, or omit databaseId when passing a full /sites/<org>/<db>/... URL." },
        );
      }
      if (route === undefined) {
        route = parsed.route;
      }
    }
    return {
      ...(input.databaseId ? { databaseId: input.databaseId } : {}),
      ...(route !== undefined ? { route } : {}),
      ...(input.html !== undefined ? { html: input.html } : {}),
    };
  }

  if (input.url) {
    const parsed = parseSiteUrlOrRelative(origin, auth, input.url, currentTab?.databaseId);
    return { databaseId: parsed.databaseId, route: parsed.route };
  }

  if (input.route !== undefined) {
    if (!currentTab?.databaseId) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "'route' requires 'databaseId' (or an active database tab in this browser session).",
        { hint: "Pass databaseId alongside route, or pass html for a standalone page." },
      );
    }
    return { databaseId: currentTab.databaseId, route: input.route };
  }

  throw new FlamingoError(
    "INVALID_QUERY",
    "Provide 'databaseId' (and optional 'route'), 'html', or a Flamingo site 'url' to navigate.",
    {
      hint: "Examples: { databaseId: 'db_...', route: '/' }, { databaseId: 'db_...', html: '...' }, { html: '...' }, or { url: '/tasks' } inside an open database session.",
    },
  );
}

function parseSiteUrlOrRelative(
  origin: string,
  auth: AuthContext,
  rawUrl: string,
  fallbackDatabaseId?: string,
): { databaseId: string; route: string; explicitDatabaseId: boolean } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Navigation URL cannot be empty.");
  }

  const originUrl = new URL(origin);
  let pathname: string;
  let search = "";
  let hash = "";

  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new FlamingoError("INVALID_QUERY", `Invalid URL '${rawUrl}'.`);
    }
    if (parsed.origin !== originUrl.origin) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Preview browser is sandboxed to Flamingo sites on '${originUrl.origin}' and cannot navigate to '${parsed.origin}'.`,
        { hint: "Pass { databaseId, route } for a hosted page, { html } for inline HTML, or a same-origin /sites/<orgId>/<databaseId>/... URL." },
      );
    }
    pathname = parsed.pathname;
    search = parsed.search;
    hash = parsed.hash;
  } else if (trimmed.startsWith("//") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Unsupported URL '${rawUrl}'. Preview browser only supports Flamingo site URLs and database-relative routes.`,
      { hint: "Pass { databaseId, route: '/' } or a database-relative route like '/tasks'." },
    );
  } else {
    const parsed = new URL(trimmed.startsWith("/") ? trimmed : `/${trimmed}`, originUrl);
    pathname = parsed.pathname;
    search = parsed.search;
    hash = parsed.hash;
  }

  const siteMatch = SITE_URL_RE.exec(pathname);
  if (siteMatch) {
    const urlOrgId = decodeURIComponent(siteMatch[1]!);
    const urlDbId = decodeURIComponent(siteMatch[2]!);
    if (urlOrgId !== auth.orgId) {
      throw new FlamingoError(
        "ORG_MISMATCH",
        `Site URL belongs to organization '${urlOrgId}', not active organization '${auth.orgId}'.`,
      );
    }
    const route = `/${siteMatch[3] ?? ""}${search}${hash}`;
    return { databaseId: urlDbId, route, explicitDatabaseId: true };
  }

  if (!fallbackDatabaseId) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Relative route '${rawUrl}' requires 'databaseId' (or an active database tab).`,
      { hint: "Pass databaseId alongside route/url, or pass a full /sites/<orgId>/<databaseId>/... path." },
    );
  }
  const normalized = normalizePreviewRoute(`${pathname}${search}${hash}`);
  return { databaseId: fallbackDatabaseId, route: normalized.display, explicitDatabaseId: false };
}

function getPageTargetId(page: Page): string | undefined {
  try {
    const target = page.target?.() as { id?: string; _targetId?: string } | undefined;
    return target?.id ?? target?._targetId;
  } catch {
    return undefined;
  }
}

async function createIsolatedTabPage(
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

async function resolveTabContextAndPage(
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

async function resolveTabPage(pages: Page[], tab: PreviewBrowserTabState): Promise<Page | null> {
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

async function applyPageEmulation(page: Page, device: PreviewDeviceProfile, colorScheme: "dark" | "light"): Promise<void> {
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
async function restoreEmulationViaCdp(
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

interface AttachedTurnHooks {
  turnDialogs: BrowserDialogEvent[];
  detach(): void;
}

async function attachTurnHooks(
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

async function ensurePreviewRuntime(frame: Frame): Promise<void> {
  const version = await frame
    .evaluate(
      () =>
        (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview?.version ?? 0,
    )
    .catch(() => 0);
  if (version === EXPECTED_PREVIEW_RUNTIME_VERSION) return;
  await frame.evaluate(PREVIEW_RUNTIME_JS);
}

async function drainInPageConsole(frame: Frame, tab: PreviewBrowserTabState): Promise<void> {
  const afterSeq = tab.lastConsoleSeq ?? 0;
  const drained = await frame
    .evaluate((seq: number) => {
      const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
      return rt ? rt.drainConsole(seq) : null;
    }, afterSeq)
    .catch(() => null);
  if (!drained) return;
  tab.lastConsoleSeq = drained.lastSeq;
  for (const item of drained.entries as PreviewRuntimeConsoleItem[]) {
    appendConsole(tab, {
      level: item.level,
      type: item.type,
      text: item.text,
      timestamp: item.timestamp,
    });
  }
  for (const err of drained.pageErrors) {
    appendPageError(tab, err);
  }
}

/**
 * Strictly resolve and verify the preview target frame:
 * - For framed hosted sites (`tab.framed === true`), NEVER fall back to `page.mainFrame()`
 *   (the same-origin Flamingo shell holding cookies/Cap'n Web bridge). Require `#flamingo-site`
 *   to exist, omit `allow-same-origin` in its `sandbox` attribute, and point at `${origin}/sandbox/`.
 * - For standalone HTML previews (`tab.mode === "standalone"`), require the page URL to stay on
 *   `${origin}${STANDALONE_PREVIEW_PATH}`.
 */
async function requireTargetFrame(page: Page, tab: PreviewBrowserTabState, origin: string): Promise<Frame> {
  const originUrl = new URL(origin);

  if (!tab.framed) {
    const outerUrl = page.url?.() ?? "";
    if (tab.mode === "standalone") {
      const expectedPrefix = `${originUrl.origin}${STANDALONE_PREVIEW_PATH}`;
      if (outerUrl && !outerUrl.startsWith(expectedPrefix)) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          `Standalone preview page navigated outside '${STANDALONE_PREVIEW_PATH}' to '${sanitizeDiagnosticUrl(outerUrl)}'.`,
          { hint: "Call browser_navigate to return to an allowed Flamingo preview page." },
        );
      }
    }
    const frame = page.mainFrame();
    await ensurePreviewRuntime(frame);
    return frame;
  }

  const outerUrl = page.url?.() ?? "";
  if (outerUrl && !outerUrl.startsWith(`${originUrl.origin}/sites/`)) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Preview browser page navigated outside Flamingo hosted sites to '${sanitizeDiagnosticUrl(outerUrl)}'.`,
      { hint: "Call browser_navigate to return to a Flamingo site route." },
    );
  }

  const expectedSandboxPrefix = tab.sandboxBase
    ? `${originUrl.origin}${tab.sandboxBase}`
    : `${originUrl.origin}/sandbox/`;

  const deadline = Date.now() + FRAME_WAIT_TIMEOUT_MS;
  let lastReason = `iframe '#${SITE_FRAME_ELEMENT_ID}' was not found in the Flamingo shell.`;
  while (Date.now() < deadline) {
    const handle = await page.$(`#${SITE_FRAME_ELEMENT_ID}`).catch(() => null);
    if (handle) {
      try {
        const sandboxAttr =
          typeof handle.evaluate === "function"
            ? await handle
                .evaluate((el) => (el instanceof Element ? el.getAttribute("sandbox") : null))
                .catch(() => null)
            : null;
        if (sandboxAttr === null) {
          throw new FlamingoError(
            "FORBIDDEN_SCOPE",
            "Refused to interact with preview iframe missing a verifiable 'sandbox' attribute.",
          );
        }
        if (/\ballow-same-origin\b/i.test(sandboxAttr)) {
          throw new FlamingoError(
            "FORBIDDEN_SCOPE",
            "Refused to interact with preview iframe carrying 'allow-same-origin'.",
          );
        }
        const frame = await handle.contentFrame();
        if (frame && frame !== page.mainFrame()) {
          const frameUrl = frame.url?.() ?? "";
          if (frameUrl.startsWith(expectedSandboxPrefix)) {
            const ready = await frame
              .evaluate(() => document.readyState === "interactive" || document.readyState === "complete")
              .catch(() => false);
            if (ready) {
              await ensurePreviewRuntime(frame);
              return frame;
            }
            lastReason = "sandboxed preview iframe document is not yet ready.";
          } else if (frameUrl && frameUrl !== "about:blank") {
            throw new FlamingoError(
              "FORBIDDEN_SCOPE",
              `Refused to access preview iframe outside '${sanitizeDiagnosticUrl(expectedSandboxPrefix)}': '${sanitizeDiagnosticUrl(frameUrl)}'.`,
              { hint: "Call browser_navigate or browser_reload to restore the sandboxed site iframe." },
            );
          } else {
            lastReason = "sandboxed preview iframe has not finished loading its /sandbox/ document.";
          }
        } else {
          lastReason = `iframe '#${SITE_FRAME_ELEMENT_ID}' has no isolated contentFrame.`;
        }
      } finally {
        if (typeof handle.dispose === "function") {
          await handle.dispose().catch(() => {});
        }
      }
    }
    await sleep(50);
  }

  throw new FlamingoError(
    "FORBIDDEN_SCOPE",
    `Refused to access Flamingo outer shell: ${lastReason}`,
    { hint: "Call browser_navigate or browser_reload to restore the sandboxed site iframe." },
  );
}

async function resolveElementHandle(frame: Frame, ref: string): Promise<ElementHandle<Element>> {
  if (typeof frame.evaluateHandle !== "function") {
    throw new FlamingoError("UPSTREAM_UNAVAILABLE", "Browser frame does not support element handles.");
  }
  const handle = await frame.evaluateHandle((targetRef: string) => {
    const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
    return rt ? rt.resolveRef(targetRef) : null;
  }, ref);
  const el = handle.asElement() as ElementHandle<Element> | null;
  if (!el) {
    await handle.dispose().catch(() => {});
    throw new FlamingoError(
      "NOT_FOUND",
      `Element ref '${ref}' was not found or is detached from the page.`,
      { hint: "Call browser_snapshot to capture the current page and obtain fresh [ref=eN] element references." },
    );
  }
  return el;
}

function throwIfRuntimeError<T extends { ok: true }>(res: PreviewRuntimeResult<T> | null | undefined, op: string): T {
  if (!res) {
    throw new FlamingoError("INTERNAL_ERROR", `Preview runtime returned no result for '${op}'.`);
  }
  if (!res.ok) {
    if (res.code === "EVAL_ERROR") {
      throw new FlamingoError("INVALID_QUERY", res.message, { hint: PAGE_EVAL_HINT });
    }
    const code = res.code === "ELEMENT_NOT_FOUND" ? "NOT_FOUND" : "INVALID_QUERY";
    throw new FlamingoError(code, res.message, {
      ...(res.code === "ELEMENT_NOT_FOUND"
        ? { hint: "Call browser_snapshot to capture fresh element refs before interacting." }
        : {}),
    });
  }
  return res;
}

async function refreshPreviewCookieIfNeeded(
  env: Env,
  origin: string,
  callerAuth: AuthContext,
  page: Page,
  tab: PreviewBrowserTabState,
): Promise<BrowserRoleInfo> {
  if (!tab.databaseId) {
    return tab.roleInfo ?? defaultRoleInfo(callerAuth);
  }
  const { auth: previewAuth, roleInfo } = await resolvePreviewAuth(env, callerAuth, tab.databaseId, tab.roleOverride);
  tab.roleInfo = roleInfo;
  const originUrl = new URL(origin);
  const token = await mintSitePreviewToken(env, {
    orgId: callerAuth.orgId,
    databaseId: tab.databaseId,
    auth: previewAuth,
    hideChrome: tab.hideChrome,
    ttlMs: PREVIEW_SESSION_KEEP_ALIVE_MS,
  });
  await page.setCookie({
    name: SITE_PREVIEW_COOKIE,
    value: token,
    url: origin,
    path: "/",
    httpOnly: true,
    sameSite: "Strict",
    secure: originUrl.protocol === "https:",
  });
  return roleInfo;
}

async function captureTabSnapshot(
  page: Page,
  frame: Frame,
  state: PreviewBrowserSessionState,
  tab: PreviewBrowserTabState,
  callerAuth: AuthContext,
  opts?: {
    onlyInteractive?: boolean;
    includePatterns?: string[];
    turnDialogs?: BrowserDialogEvent[];
    note?: string;
  },
): Promise<BrowserSnapshotResult> {
  await drainInPageConsole(frame, tab);
  const rawSnap = (await frame.evaluate(() => {
    const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
    return rt ? rt.snapshot() : null;
  })) as PreviewRuntimeSnapshotOutput | null;

  const pageTitle = rawSnap?.title || (await page.title().catch(() => "")) || tab.title;
  const outerUrl = sanitizeDiagnosticUrl(page.url?.() || tab.url);
  tab.title = pageTitle;
  if (outerUrl && outerUrl !== "about:blank") {
    tab.url = outerUrl;
  }

  const rawYaml = rawSnap?.yaml ?? "- document: (empty)";
  const filteredYaml = filterAriaSnapshot(rawYaml, {
    onlyInteractive: opts?.onlyInteractive,
    includePatterns: opts?.includePatterns,
  });

  const dialogNotes: string[] = [];
  if (opts?.turnDialogs && opts.turnDialogs.length > 0) {
    for (const d of opts.turnDialogs) {
      if (d.autoHandled) {
        dialogNotes.push(
          `Modal ${d.type} dialog "${d.message}" was auto-${d.action} to prevent blocking. Call browser_handle_dialog before triggering to explicitly accept/dismiss or pass promptText.`,
        );
      }
    }
  }
  const combinedNote = [opts?.note, ...dialogNotes].filter(Boolean).join(" ") || undefined;

  return {
    sessionId: state.sessionId,
    url: tab.url,
    title: tab.title,
    ...(tab.route ? { route: tab.route } : {}),
    ...(tab.databaseId ? { databaseId: tab.databaseId } : {}),
    mode: tab.mode,
    role: tab.roleInfo ?? defaultRoleInfo(callerAuth),
    snapshot: filteredYaml || "- document: (no matching elements)",
    ...(state.tabs.length > 1 ? { tabs: buildTabSummaries(state) } : {}),
    ...(opts?.turnDialogs && opts.turnDialogs.length > 0 ? { dialogs: opts.turnDialogs } : {}),
    consoleSummary: consoleSummaryOf(tab),
    ...(combinedNote ? { note: combinedNote } : {}),
  };
}

async function navigatePageToPrepared(
  page: Page,
  origin: string,
  prepared: PreparedPreview,
  tab: PreviewBrowserTabState,
  turnHooks: AttachedTurnHooks,
): Promise<void> {
  const originUrl = new URL(origin);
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

  tab.mode = prepared.mode;
  tab.databaseId = prepared.databaseId;
  tab.route = prepared.routeDisplay;
  tab.siteUrl = prepared.siteUrl;
  tab.framed = prepared.framed;
  tab.sandboxBase = prepared.sandboxBase;
  tab.roleInfo = prepared.roleInfo;
  tab.url = prepared.siteUrl ?? prepared.targetUrl;
  tab.lastConsoleSeq = 0;

  try {
    await page.goto(prepared.targetUrl, {
      waitUntil: "networkidle2",
      timeout: NAVIGATION_TIMEOUT_MS,
    });
  } catch (err) {
    if (!isNavigationTimeout(err)) throw err;
    appendConsole(tab, {
      level: "warning",
      type: "warning",
      text: `Navigation did not reach network idle within ${NAVIGATION_TIMEOUT_MS}ms; continuing with current page state.`,
      timestamp: Date.now(),
    });
  }

  await page.evaluate((name: string) => {
    window.name = name;
  }, `${TAB_NAME_PREFIX}${tab.tabId}`).catch(() => {});

  const frame = await requireTargetFrame(page, tab, origin);
  await settleFrame(frame, ACTION_SETTLE_MS);
  void turnHooks;
}

function mapModifierToKey(mod: BrowserKeyModifier): KeyInput {
  if (mod === "ControlOrMeta") return "Control";
  return mod as KeyInput;
}

async function pressKeySpec(page: Page, keySpec: string): Promise<void> {
  const parts = keySpec.split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length <= 1) {
    await page.keyboard.press(keySpec as KeyInput);
    return;
  }
  const modifiers = parts.slice(0, -1).map((m) => (m === "ControlOrMeta" ? "Control" : m) as KeyInput);
  const mainKey = parts[parts.length - 1]! as KeyInput;
  for (const mod of modifiers) {
    await page.keyboard.down(mod);
  }
  try {
    await page.keyboard.press(mainKey);
  } finally {
    for (const mod of [...modifiers].reverse()) {
      await page.keyboard.up(mod);
    }
  }
}

async function disconnectBrowser(browser: Browser | undefined): Promise<void> {
  if (!browser) return;
  if (typeof browser.disconnect === "function") {
    await browser.disconnect().catch(() => {});
  }
}

export class PreviewBrowserService {
  private readonly env: Env;
  private readonly origin: string;
  private readonly connector: PreviewBrowserConnector;

  constructor(env: Env, origin: string, connector: PreviewBrowserConnector = defaultConnector) {
    this.env = env;
    this.origin = origin;
    this.connector = connector;
  }

  private async disposeRemoteHandles(
    auth: AuthContext,
    handles: readonly PreviewBrowserDisposableHandle[],
  ): Promise<void> {
    if (handles.length === 0) return;
    let binding: BrowserWorker;
    let isExternalCdp: boolean;
    try {
      ({ binding, isExternalCdp } = resolveBrowserBinding(this.env));
    } catch {
      return;
    }
    const acked: string[] = [];
    for (const handle of handles) {
      let browser: Browser | undefined;
      try {
        browser = await this.connector.reconnect(binding, {
          cdpSessionId: handle.cdpSessionId,
          isExternalCdp: handle.backendKind === "external_cdp" || isExternalCdp,
        });
        if (handle.backendKind === "external_cdp") {
          const contexts = typeof browser.browserContexts === "function" ? browser.browserContexts() : [];
          for (const ctxId of handle.browserContextIds) {
            const ctx = contexts.find((c) => c.id === ctxId);
            if (ctx) {
              try {
                await ctx.close();
              } catch (err) {
                if (!isPermanentSessionGoneError(err)) throw err;
              }
            }
          }
          await disconnectBrowser(browser);
          browser = undefined;
        } else {
          try {
            await browser.close();
          } catch (err) {
            if (!isPermanentSessionGoneError(err)) throw err;
          }
          browser = undefined;
        }
        acked.push(handle.sessionId);
      } catch (err) {
        await disconnectBrowser(browser);
        if (isPermanentSessionGoneError(err)) {
          acked.push(handle.sessionId);
        }
      }
    }
    if (acked.length > 0) {
      await memberStub(this.env, auth).ackPreviewDisposals(acked).catch(() => {});
    }
  }

  private async acquireSessionLease(
    auth: AuthContext,
    sessionId: string | undefined,
  ): Promise<{ leaseId: string; state: PreviewBrowserSessionState | null }> {
    const member = memberStub(this.env, auth);
    const leaseId = createId("session");
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const res = await member.acquirePreviewSessionLease(sessionId, leaseId);
      if (res.evicted.length > 0) {
        await this.disposeRemoteHandles(auth, res.evicted).catch(() => {});
      }
      if (res.acquired) {
        return {
          leaseId,
          state: res.state ? (structuredClone(res.state) as PreviewBrowserSessionState) : null,
        };
      }
      if (attempt < 5) {
        await sleep(Math.min(250, res.retryAfterMs));
      }
    }
    throw new FlamingoError(
      "VERSION_CONFLICT",
      "Another browser tool call is currently operating on this preview session.",
      {
        retryable: true,
        hint: "Retry once the in-flight browser call completes, or pass a distinct sessionId for parallel sessions.",
      },
    );
  }

  private async saveSession(
    auth: AuthContext,
    state: PreviewBrowserSessionState,
    opts?: { leaseId?: string; expectedVersion?: number; releaseLease?: boolean },
  ): Promise<void> {
    const now = Date.now();
    state.updatedAt = now;
    state.expiresAt = now + PREVIEW_SESSION_KEEP_ALIVE_MS;
    const { evicted } = await memberStub(this.env, auth).savePreviewSession(state, opts);
    if (evicted.length > 0) {
      await this.disposeRemoteHandles(auth, evicted).catch(() => {});
    }
  }

  private async loadActiveSession(
    auth: AuthContext,
    sessionId?: string,
  ): Promise<PreviewBrowserSessionState> {
    const raw = await memberStub(this.env, auth).getPreviewSession(sessionId);
    const state = raw ? (structuredClone(raw) as PreviewBrowserSessionState) : null;
    if (!state || state.tabs.length === 0) {
      throw new FlamingoError(
        "NOT_FOUND",
        sessionId
          ? `Preview browser session '${sessionId}' was not found or has expired.`
          : "No active preview browser session.",
        { hint: "Call browser_navigate({ databaseId, route }) (or { html }) first to open a page." },
      );
    }
    return state;
  }

  private async withActiveTab<T, P = undefined>(
    auth: AuthContext,
    sessionId: string | undefined,
    fn: (ctx: {
      browser: Browser;
      state: PreviewBrowserSessionState;
      tab: PreviewBrowserTabState;
      page: Page;
      frame: Frame;
      hooks: AttachedTurnHooks;
      roleInfo: BrowserRoleInfo;
      preparedData: P;
    }) => Promise<T>,
    opts?: {
      skipRuntime?: boolean;
      skipCookieRefresh?: boolean;
      interceptedHtml?: Map<string, { body: string; headers: Record<string, string> }>;
      prepareForTab?: (ctx: {
        state: PreviewBrowserSessionState;
        tab: PreviewBrowserTabState;
      }) => Promise<{
        interceptedHtml?: Map<string, { body: string; headers: Record<string, string> }>;
        skipRuntime?: boolean;
        skipCookieRefresh?: boolean;
        data: P;
      }>;
    },
  ): Promise<T> {
    const { leaseId, state } = await this.acquireSessionLease(auth, sessionId);
    if (!state || state.tabs.length === 0) {
      throw new FlamingoError(
        "NOT_FOUND",
        sessionId
          ? `Preview browser session '${sessionId}' was not found or has expired.`
          : "No active preview browser session.",
        { hint: "Call browser_navigate({ databaseId, route }) (or { html }) first to open a page." },
      );
    }

    const member = memberStub(this.env, auth);
    let leaseHeld = true;
    let browser: Browser | undefined;
    try {
      const tabIndex = Math.min(Math.max(state.activeTabIndex, 0), state.tabs.length - 1);
      state.activeTabIndex = tabIndex;
      const tab = state.tabs[tabIndex]!;

      let interceptedHtml = opts?.interceptedHtml;
      let skipRuntime = Boolean(opts?.skipRuntime);
      let skipCookieRefresh = Boolean(opts?.skipCookieRefresh);
      let preparedData = undefined as P;
      if (opts?.prepareForTab) {
        const prep = await opts.prepareForTab({ state, tab });
        if (prep.interceptedHtml !== undefined) interceptedHtml = prep.interceptedHtml;
        if (prep.skipRuntime !== undefined) skipRuntime = prep.skipRuntime;
        if (prep.skipCookieRefresh !== undefined) skipCookieRefresh = prep.skipCookieRefresh;
        preparedData = prep.data;
      }

      const { binding, isExternalCdp } = resolveBrowserBinding(this.env);
      try {
        browser = await this.connector.reconnect(binding, {
          cdpSessionId: state.cdpSessionId,
          isExternalCdp: state.backendKind === "external_cdp" || isExternalCdp,
        });
      } catch (err) {
        if (isPermanentSessionGoneError(err)) {
          await member
            .deletePreviewSession(state.sessionId, {
              leaseId,
              expectedVersion: state.version,
              queueDisposal: true,
            })
            .catch(() => {});
          leaseHeld = false;
          throw new FlamingoError(
            "NOT_FOUND",
            `Preview browser session '${state.sessionId}' is no longer reachable and was cleared: ${err instanceof Error ? err.message : String(err)}`,
            { hint: "Call browser_navigate to start a fresh preview browser session." },
          );
        }
        throw mapBrowserError(err);
      }

      let page: Page | null;
      try {
        ({ page } = await resolveTabContextAndPage(browser, state, tab));
      } catch (err) {
        if (isPermanentSessionGoneError(err)) {
          await member
            .deletePreviewSession(state.sessionId, {
              leaseId,
              expectedVersion: state.version,
              queueDisposal: true,
            })
            .catch(() => {});
          leaseHeld = false;
        }
        throw err;
      }
      if (!page) {
        await member
          .deletePreviewSession(state.sessionId, {
            leaseId,
            expectedVersion: state.version,
            queueDisposal: true,
          })
          .catch(() => {});
        leaseHeld = false;
        throw new FlamingoError("NOT_FOUND", "Active preview browser tab was closed.", {
          hint: "Call browser_navigate to open a new preview tab.",
        });
      }
      tab.targetId = getPageTargetId(page) ?? tab.targetId;

      // Restore exact device viewport/DPR/touch/colorScheme/UA via CDP without reloading.
      await restoreEmulationViaCdp(page, tab.device, tab.colorScheme);

      const roleInfo = skipCookieRefresh
        ? (tab.roleInfo ?? defaultRoleInfo(auth))
        : await refreshPreviewCookieIfNeeded(this.env, this.origin, auth, page, tab);
      const hooks = await attachTurnHooks(page, new URL(this.origin), tab, interceptedHtml);
      try {
        const frame = skipRuntime ? page.mainFrame() : await requireTargetFrame(page, tab, this.origin);
        const result = await fn({ browser, state, tab, page, frame, hooks, roleInfo, preparedData });
        await this.saveSession(auth, state, {
          leaseId,
          expectedVersion: state.version,
          releaseLease: true,
        });
        leaseHeld = false;
        return result;
      } finally {
        hooks.detach();
      }
    } catch (err) {
      throw mapBrowserError(err);
    } finally {
      if (leaseHeld) {
        await member.releasePreviewSessionLease(state.sessionId, leaseId).catch(() => {});
      }
      await disconnectBrowser(browser);
    }
  }

  /* ----------------------------- Navigation ----------------------------- */

  async navigate(auth: AuthContext, input: BrowserNavigateInput): Promise<BrowserSnapshotResult> {
    const member = memberStub(this.env, auth);
    const { leaseId, state: existing } = await this.acquireSessionLease(auth, input.sessionId);
    const leasedSessionId = existing?.sessionId ?? null;
    let leaseHeld = leasedSessionId !== null;
    const existingTab = existing ? existing.tabs[existing.activeTabIndex] : undefined;

    let browser: Browser | undefined;
    let newlyAcquiredBrowser = false;
    let resolvedIsExternalCdp = false;
    let newlyCreatedContext: BrowserContext | null = null;
    try {
      const target = parseNavigateTarget(this.origin, auth, input, existingTab);
      validateDraftHtmlSize(target.html);

      // Determine effective role override: explicit override on call wins, else keep tab's override if staying in same DB.
      const roleOverride: PreviewBrowserRoleOverride | undefined =
        input.asRoles !== undefined || input.asUser !== undefined
          ? { asRoles: input.asRoles, asUser: input.asUser }
          : target.databaseId && existingTab?.databaseId === target.databaseId
            ? existingTab.roleOverride
            : undefined;

      const device = resolvePreviewDevice({
        device: input.device ?? existingTab?.device.device ?? "desktop",
        width: input.width ?? (input.device ? undefined : existingTab?.device.width),
        height: input.height ?? (input.device ? undefined : existingTab?.device.height),
        deviceScaleFactor: input.deviceScaleFactor ?? (input.device ? undefined : existingTab?.device.deviceScaleFactor),
        isMobile: input.isMobile ?? (input.device ? undefined : existingTab?.device.isMobile),
        hasTouch: input.hasTouch ?? (input.device ? undefined : existingTab?.device.hasTouch),
        userAgent: input.userAgent ?? (input.device ? undefined : existingTab?.device.userAgent),
      });
      const colorScheme = input.colorScheme ?? existingTab?.colorScheme ?? "dark";
      const hideChrome = input.hideChrome ?? existingTab?.hideChrome ?? true;

      // Validate permissions, role simulation authority, and page existence BEFORE launching/connecting Chromium.
      const prepared = await preparePreview(
        this.env,
        this.origin,
        auth,
        {
          databaseId: target.databaseId,
          route: target.route,
          html: target.html,
          colorScheme,
          hideChrome,
          asRoles: roleOverride?.asRoles,
          asUser: roleOverride?.asUser,
        },
        { cookieTtlMs: PREVIEW_SESSION_KEEP_ALIVE_MS },
      );

      const { binding, isExternalCdp } = resolveBrowserBinding(this.env);
      resolvedIsExternalCdp = isExternalCdp;
      let state: PreviewBrowserSessionState | null = existing;
      let page: Page | null = null;

      if (state) {
        try {
          browser = await this.connector.reconnect(binding, {
            cdpSessionId: state.cdpSessionId,
            isExternalCdp: state.backendKind === "external_cdp" || isExternalCdp,
          });
          const tab = state.tabs[state.activeTabIndex];
          if (tab) {
            const resolved = await resolveTabContextAndPage(browser, state, tab);
            page = resolved.page;
            if (!page) {
              if (resolved.context) {
                page = await resolved.context.newPage();
              } else {
                const created = await createIsolatedTabPage(browser);
                page = created.page;
                newlyCreatedContext = created.context;
                if (created.browserContextId) tab.browserContextId = created.browserContextId;
              }
            }
          }
        } catch (err) {
          if (!isPermanentSessionGoneError(err)) {
            throw err;
          }
          // Permanently gone remote session — cleanly spin up a fresh one while queuing surviving handles for disposal.
          await disconnectBrowser(browser);
          browser = undefined;
          await member
            .deletePreviewSession(state.sessionId, {
              leaseId,
              expectedVersion: state.version,
              queueDisposal: true,
            })
            .catch(() => {});
          leaseHeld = false;
          state = null;
        }
      }

      if (!state || !browser) {
        const originUrl = new URL(this.origin);
        const acquired = await this.connector.acquireAndConnect(binding, {
          keepAliveMs: PREVIEW_SESSION_KEEP_ALIVE_MS,
          isExternalCdp,
          allowedDomains: [originUrl.hostname],
        });
        browser = acquired.browser;
        newlyAcquiredBrowser = true;
        const created = await createIsolatedTabPage(browser);
        page = created.page;
        newlyCreatedContext = created.context;
        const now = Date.now();
        const tabId = createId("session");
        state = {
          sessionId: input.sessionId?.trim() || createId("session"),
          orgId: auth.orgId,
          ownerUid: auth.uid!,
          backendKind: isExternalCdp ? "external_cdp" : "cf_browser",
          ...(acquired.cdpSessionId ? { cdpSessionId: acquired.cdpSessionId } : {}),
          activeTabIndex: 0,
          tabs: [
            {
              tabId,
              targetId: getPageTargetId(page),
              ...(created.browserContextId ? { browserContextId: created.browserContextId } : {}),
              mode: prepared.mode,
              databaseId: prepared.databaseId,
              route: prepared.routeDisplay,
              siteUrl: prepared.siteUrl,
              framed: prepared.framed,
              sandboxBase: prepared.sandboxBase,
              device,
              colorScheme,
              hideChrome,
              roleOverride,
              roleInfo: prepared.roleInfo,
              title: "",
              url: prepared.siteUrl ?? prepared.targetUrl,
              consoleMessages: [],
              pageErrors: [],
              networkRequests: [],
              draftHtml: target.html,
            },
          ],
          createdAt: now,
          updatedAt: now,
          expiresAt: now + PREVIEW_SESSION_KEEP_ALIVE_MS,
        };
      }

      const tab = state.tabs[state.activeTabIndex]!;
      tab.targetId = getPageTargetId(page!) ?? tab.targetId;
      tab.device = device;
      tab.colorScheme = colorScheme;
      tab.hideChrome = hideChrome;
      tab.roleOverride = roleOverride;
      tab.draftHtml = target.html;
      tab.consoleMessages = [];
      tab.pageErrors = [];
      tab.networkRequests = [];
      tab.lastConsoleSeq = 0;

      await applyPageEmulation(page!, device, colorScheme);
      const hooks = await attachTurnHooks(page!, new URL(this.origin), tab, prepared.interceptedHtml);
      try {
        await navigatePageToPrepared(page!, this.origin, prepared, tab, hooks);
        recordTabHistory(tab, {
          mode: prepared.mode,
          databaseId: prepared.databaseId,
          route: prepared.routeDisplay,
          siteUrl: prepared.siteUrl,
          framed: prepared.framed,
          roleOverride,
          draftHtml: target.html,
        });
        const frame = await requireTargetFrame(page!, tab, this.origin);
        const result = await captureTabSnapshot(page!, frame, state, tab, auth, {
          turnDialogs: hooks.turnDialogs,
        });
        await this.saveSession(auth, state, {
          ...(leaseHeld ? { leaseId, expectedVersion: state.version, releaseLease: true } : {}),
        });
        leaseHeld = false;
        newlyAcquiredBrowser = false;
        newlyCreatedContext = null;
        return result;
      } finally {
        hooks.detach();
      }
    } catch (err) {
      if (newlyCreatedContext) {
        await newlyCreatedContext.close().catch(() => {});
      }
      if (newlyAcquiredBrowser && browser && !resolvedIsExternalCdp) {
        await browser.close().catch(() => {});
        browser = undefined;
      }
      throw mapBrowserError(err);
    } finally {
      if (leaseHeld && leasedSessionId) {
        await member.releasePreviewSessionLease(leasedSessionId, leaseId).catch(() => {});
      }
      await disconnectBrowser(browser);
    }
  }

  private async navigateHistoryStep(
    auth: AuthContext,
    input: BrowserSessionInput,
    delta: -1 | 1,
  ): Promise<BrowserSnapshotResult> {
    return this.withActiveTab<
      BrowserSnapshotResult,
      | { kind: "recorded"; nextIndex: number; entry: PreviewBrowserHistoryEntry; prepared: PreparedPreview }
      | { kind: "boundary"; note: string }
      | { kind: "native" }
    >(
      auth,
      input.sessionId,
      async ({ page, frame, state, tab, hooks, preparedData }) => {
        if (preparedData.kind === "boundary") {
          return captureTabSnapshot(page, frame, state, tab, auth, {
            turnDialogs: hooks.turnDialogs,
            note: preparedData.note,
          });
        }
        if (preparedData.kind === "recorded") {
          tab.roleOverride = preparedData.entry.roleOverride;
          tab.draftHtml = preparedData.entry.draftHtml;
          tab.historyIndex = preparedData.nextIndex;
          await navigatePageToPrepared(page, this.origin, preparedData.prepared, tab, hooks);
          const nextFrame = await requireTargetFrame(page, tab, this.origin);
          await settleFrame(nextFrame, ACTION_SETTLE_MS);
          return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
        }
        if (delta < 0) {
          await page.goBack({ waitUntil: "networkidle2", timeout: NAVIGATION_TIMEOUT_MS }).catch((err) => {
            if (!isNavigationTimeout(err)) throw err;
          });
        } else {
          await page.goForward({ waitUntil: "networkidle2", timeout: NAVIGATION_TIMEOUT_MS }).catch((err) => {
            if (!isNavigationTimeout(err)) throw err;
          });
        }
        const nextFrame = await requireTargetFrame(page, tab, this.origin);
        await settleFrame(nextFrame, ACTION_SETTLE_MS);
        return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
      },
      {
        prepareForTab: async ({ tab }) => {
          const history = tab.history ?? [];
          const curIndex = typeof tab.historyIndex === "number" ? tab.historyIndex : history.length - 1;
          const nextIndex = curIndex + delta;
          if (history.length > 0 && nextIndex >= 0 && nextIndex < history.length) {
            const entry = history[nextIndex]!;
            const prepared = await preparePreview(
              this.env,
              this.origin,
              auth,
              {
                databaseId: entry.databaseId,
                route: entry.route,
                html: entry.mode === "draft" || entry.mode === "standalone" ? entry.draftHtml : undefined,
                colorScheme: tab.colorScheme,
                hideChrome: tab.hideChrome,
                asRoles: entry.roleOverride?.asRoles,
                asUser: entry.roleOverride?.asUser,
              },
              { cookieTtlMs: PREVIEW_SESSION_KEEP_ALIVE_MS },
            );
            return {
              skipRuntime: true,
              skipCookieRefresh: true,
              interceptedHtml: prepared.interceptedHtml,
              data: { kind: "recorded", nextIndex, entry, prepared },
            };
          }
          if (history.length > 1) {
            return {
              data: {
                kind: "boundary",
                note:
                  delta < 0
                    ? "Already at the oldest recorded entry in this tab's navigation history."
                    : "Already at the newest recorded entry in this tab's navigation history.",
              },
            };
          }
          return { data: { kind: "native" } };
        },
      },
    );
  }

  async navigateBack(auth: AuthContext, input: BrowserSessionInput): Promise<BrowserSnapshotResult> {
    return this.navigateHistoryStep(auth, input, -1);
  }

  async navigateForward(auth: AuthContext, input: BrowserSessionInput): Promise<BrowserSnapshotResult> {
    return this.navigateHistoryStep(auth, input, 1);
  }

  async reload(auth: AuthContext, input: BrowserSessionInput): Promise<BrowserSnapshotResult> {
    return this.withActiveTab<BrowserSnapshotResult, PreparedPreview | undefined>(
      auth,
      input.sessionId,
      async ({ page, state, tab, hooks, preparedData }) => {
        tab.lastConsoleSeq = 0;
        if (preparedData) {
          await navigatePageToPrepared(page, this.origin, preparedData, tab, hooks);
        } else {
          await page.reload({ waitUntil: "networkidle2", timeout: NAVIGATION_TIMEOUT_MS }).catch((err) => {
            if (!isNavigationTimeout(err)) throw err;
          });
        }
        const nextFrame = await requireTargetFrame(page, tab, this.origin);
        await settleFrame(nextFrame, ACTION_SETTLE_MS);
        return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
      },
      {
        skipRuntime: true,
        prepareForTab: async ({ tab }) => {
          if ((tab.mode === "draft" || tab.mode === "standalone") && tab.draftHtml !== undefined) {
            const prepared = await preparePreview(
              this.env,
              this.origin,
              auth,
              {
                databaseId: tab.databaseId,
                route: tab.route,
                html: tab.draftHtml,
                colorScheme: tab.colorScheme,
                hideChrome: tab.hideChrome,
                asRoles: tab.roleOverride?.asRoles,
                asUser: tab.roleOverride?.asUser,
              },
              { cookieTtlMs: PREVIEW_SESSION_KEEP_ALIVE_MS },
            );
            return {
              skipRuntime: true,
              skipCookieRefresh: true,
              interceptedHtml: prepared.interceptedHtml,
              data: prepared,
            };
          }
          return { skipRuntime: true, data: undefined };
        },
      },
    );
  }

  /* ----------------------------- Snapshot & Interaction ----------------------------- */

  async snapshot(auth: AuthContext, input: BrowserSnapshotInput): Promise<BrowserSnapshotResult> {
    return this.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
      return captureTabSnapshot(page, frame, state, tab, auth, {
        onlyInteractive: input.onlyInteractive,
        includePatterns: input.includePatterns,
        turnDialogs: hooks.turnDialogs,
      });
    });
  }

  async click(auth: AuthContext, input: BrowserClickInput): Promise<BrowserSnapshotResult> {
    return this.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
      const handle = await resolveElementHandle(frame, input.ref);
      const modifiers = (input.modifiers ?? []).map(mapModifierToKey);
      try {
        for (const mod of modifiers) await page.keyboard.down(mod);
        await handle.click({
          button: input.button ?? "left",
          count: input.doubleClick ? 2 : 1,
        });
      } finally {
        for (const mod of [...modifiers].reverse()) await page.keyboard.up(mod).catch(() => {});
        await handle.dispose().catch(() => {});
      }
      const nextFrame = await requireTargetFrame(page, tab, this.origin);
      await settleFrame(nextFrame, ACTION_SETTLE_MS);
      return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
    });
  }

  async hover(auth: AuthContext, input: BrowserHoverInput): Promise<BrowserSnapshotResult> {
    return this.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
      const handle = await resolveElementHandle(frame, input.ref);
      try {
        await handle.hover();
      } finally {
        await handle.dispose().catch(() => {});
      }
      await settleFrame(frame, ACTION_SETTLE_MS);
      return captureTabSnapshot(page, frame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
    });
  }

  async drag(auth: AuthContext, input: BrowserDragInput): Promise<BrowserSnapshotResult> {
    return this.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
      const startInfo = await frame.evaluate((ref: string) => {
        const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
        return rt && typeof rt.refInfo === "function" ? rt.refInfo(ref) : null;
      }, input.startRef);
      const useHtml5Drag = Boolean(startInfo && startInfo.ok && startInfo.isDraggable);

      if (useHtml5Drag) {
        const res = await frame.evaluate(
          (sRef: string, eRef: string) => {
            const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
            return rt ? rt.dragElements(sRef, eRef) : null;
          },
          input.startRef,
          input.endRef,
        );
        throwIfRuntimeError(res, "browser_drag");
      } else {
        const startHandle = await resolveElementHandle(frame, input.startRef);
        const endHandle = await resolveElementHandle(frame, input.endRef);
        try {
          const startBox = await startHandle.boundingBox();
          const endBox = await endHandle.boundingBox();
          if (!startBox || !endBox) {
            throw new FlamingoError(
              "INVALID_QUERY",
              "Cannot drag elements that have no visible bounding box.",
            );
          }
          await page.mouse.move(startBox.x + startBox.width / 2, startBox.y + startBox.height / 2);
          await page.mouse.down();
          await page.mouse.move(endBox.x + endBox.width / 2, endBox.y + endBox.height / 2, { steps: 5 });
          await page.mouse.up();
        } finally {
          await startHandle.dispose().catch(() => {});
          await endHandle.dispose().catch(() => {});
        }
      }

      const nextFrame = await requireTargetFrame(page, tab, this.origin);
      await settleFrame(nextFrame, ACTION_SETTLE_MS);
      return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
    });
  }

  async type(auth: AuthContext, input: BrowserTypeInput): Promise<BrowserSnapshotResult> {
    return this.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
      if (input.slowly) {
        const handle = await resolveElementHandle(frame, input.ref);
        try {
          await handle.click();
          await page.keyboard.type(input.text, { delay: 15 });
        } finally {
          await handle.dispose().catch(() => {});
        }
      } else {
        const res = await frame.evaluate(
          (ref: string, text: string) => {
            const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
            return rt ? rt.fillElement(ref, text) : null;
          },
          input.ref,
          input.text,
        );
        throwIfRuntimeError(res, "browser_type");
      }

      if (input.submit) {
        await page.keyboard.press("Enter");
      }
      const nextFrame = await requireTargetFrame(page, tab, this.origin);
      await settleFrame(nextFrame, ACTION_SETTLE_MS);
      return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
    });
  }

  async fillForm(auth: AuthContext, input: BrowserFillFormInput): Promise<BrowserSnapshotResult> {
    return this.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
      for (const field of input.fields) {
        if (field.type === "textbox" || field.type === "slider") {
          const res = await frame.evaluate(
            (ref: string, value: string) => {
              const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
              return rt ? rt.fillElement(ref, value) : null;
            },
            field.ref,
            field.value,
          );
          throwIfRuntimeError(res, `browser_fill_form(${field.name})`);
        } else if (field.type === "checkbox" || field.type === "radio") {
          const res = await frame.evaluate(
            (ref: string, checked: boolean) => {
              const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
              return rt ? rt.setChecked(ref, checked) : null;
            },
            field.ref,
            field.value === "true",
          );
          throwIfRuntimeError(res, `browser_fill_form(${field.name})`);
        } else if (field.type === "combobox") {
          const res = await frame.evaluate(
            (ref: string, values: string[]) => {
              const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
              return rt ? rt.selectOption(ref, values) : null;
            },
            field.ref,
            [field.value],
          );
          throwIfRuntimeError(res, `browser_fill_form(${field.name})`);
        }
      }
      const nextFrame = await requireTargetFrame(page, tab, this.origin);
      await settleFrame(nextFrame, ACTION_SETTLE_MS);
      return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
    });
  }

  async selectOption(auth: AuthContext, input: BrowserSelectOptionInput): Promise<BrowserSnapshotResult> {
    return this.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
      const res = await frame.evaluate(
        (ref: string, values: string[]) => {
          const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
          return rt ? rt.selectOption(ref, values) : null;
        },
        input.ref,
        input.values,
      );
      throwIfRuntimeError(res, "browser_select_option");
      const nextFrame = await requireTargetFrame(page, tab, this.origin);
      await settleFrame(nextFrame, ACTION_SETTLE_MS);
      return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
    });
  }

  async pressKey(auth: AuthContext, input: BrowserPressKeyInput): Promise<BrowserSnapshotResult> {
    return this.withActiveTab(auth, input.sessionId, async ({ page, tab, state, hooks }) => {
      await pressKeySpec(page, input.key);
      const nextFrame = await requireTargetFrame(page, tab, this.origin);
      await settleFrame(nextFrame, ACTION_SETTLE_MS);
      return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
    });
  }

  /* ----------------------------- Coordinate Mouse Tools ----------------------------- */

  async mouseMoveXy(auth: AuthContext, input: BrowserMouseMoveInput): Promise<BrowserSnapshotResult> {
    return this.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
      await page.mouse.move(input.x, input.y);
      await settleFrame(frame, ACTION_SETTLE_MS);
      return captureTabSnapshot(page, frame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
    });
  }

  async mouseClickXy(auth: AuthContext, input: BrowserMouseClickInput): Promise<BrowserSnapshotResult> {
    return this.withActiveTab(auth, input.sessionId, async ({ page, state, tab, hooks }) => {
      await page.mouse.click(input.x, input.y, {
        button: input.button ?? "left",
        count: input.doubleClick ? 2 : 1,
      });
      const nextFrame = await requireTargetFrame(page, tab, this.origin);
      await settleFrame(nextFrame, ACTION_SETTLE_MS);
      return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
    });
  }

  async mouseDragXy(auth: AuthContext, input: BrowserMouseDragInput): Promise<BrowserSnapshotResult> {
    return this.withActiveTab(auth, input.sessionId, async ({ page, state, tab, hooks }) => {
      await page.mouse.move(input.startX, input.startY);
      await page.mouse.down();
      await page.mouse.move(input.endX, input.endY, { steps: 5 });
      await page.mouse.up();
      const nextFrame = await requireTargetFrame(page, tab, this.origin);
      await settleFrame(nextFrame, ACTION_SETTLE_MS);
      return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
    });
  }

  /* ----------------------------- Screenshot, Console, Network, Evaluate ----------------------------- */

  async takeScreenshot(auth: AuthContext, input: BrowserTakeScreenshotInput): Promise<BrowserScreenshotResult> {
    if (input.fullPage && input.ref) {
      throw new FlamingoError("INVALID_QUERY", "'fullPage' cannot be combined with an element 'ref' screenshot.");
    }
    return this.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab }) => {
      const format: "png" | "jpeg" = input.raw ? "png" : (input.type ?? "png");
      const mimeType: "image/png" | "image/jpeg" = format === "png" ? "image/png" : "image/jpeg";

      if (input.ref) {
        const handle = await resolveElementHandle(frame, input.ref);
        try {
          const box = await handle.boundingBox();
          const base64 = (await handle.screenshot({
            type: format,
            encoding: "base64",
            ...(format === "jpeg" ? { quality: 80 } : {}),
          })) as string;
          return {
            sessionId: state.sessionId,
            screenshotBase64: base64,
            mimeType,
            width: Math.ceil(box?.width ?? tab.device.width),
            height: Math.ceil(box?.height ?? tab.device.height),
            url: tab.url,
            title: tab.title,
            ...(input.element ? { element: input.element } : {}),
            ref: input.ref,
          };
        } finally {
          await handle.dispose().catch(() => {});
        }
      }

      let captureHeight = tab.device.height;
      if (input.fullPage) {
        const contentHeight = await frame
          .evaluate(() => {
            const docEl = document.documentElement;
            const body = document.body;
            return Math.ceil(
              Math.max(docEl?.scrollHeight ?? 0, body?.scrollHeight ?? 0, docEl?.offsetHeight ?? 0, body?.offsetHeight ?? 0),
            );
          })
          .catch(() => tab.device.height);
        captureHeight = Math.min(Math.max(contentHeight, tab.device.height), MAX_CAPTURE_HEIGHT);
        if (captureHeight !== tab.device.height) {
          await page.setViewport({
            width: tab.device.width,
            height: captureHeight,
            deviceScaleFactor: tab.device.deviceScaleFactor,
            isMobile: tab.device.isMobile,
            hasTouch: tab.device.hasTouch,
            isLandscape: tab.device.isLandscape,
          });
          await settleFrame(frame, 0);
        }
      }

      try {
        const base64 = (await page.screenshot({
          type: format,
          encoding: "base64",
          fullPage: false,
          ...(format === "jpeg" ? { quality: 80 } : {}),
        })) as string;
        return {
          sessionId: state.sessionId,
          screenshotBase64: base64,
          mimeType,
          width: tab.device.width,
          height: captureHeight,
          url: tab.url,
          title: tab.title,
        };
      } finally {
        if (captureHeight !== tab.device.height) {
          await page.setViewport({
            width: tab.device.width,
            height: tab.device.height,
            deviceScaleFactor: tab.device.deviceScaleFactor,
            isMobile: tab.device.isMobile,
            hasTouch: tab.device.hasTouch,
            isLandscape: tab.device.isLandscape,
          }).catch(() => {});
        }
      }
    });
  }

  async consoleMessages(auth: AuthContext, input: BrowserConsoleMessagesInput): Promise<BrowserConsoleResult> {
    return this.withActiveTab(auth, input.sessionId, async ({ frame, state, tab }) => {
      await drainInPageConsole(frame, tab);
      const maxRank = CONSOLE_LEVEL_RANK[input.level ?? "info"];
      const filtered = tab.consoleMessages.filter((m) => CONSOLE_LEVEL_RANK[m.level] <= maxRank);
      const summary = consoleSummaryOf(tab);
      const pageErrors = [...tab.pageErrors];
      if (input.clear) {
        tab.consoleMessages = [];
        tab.pageErrors = [];
      }
      return {
        sessionId: state.sessionId,
        url: tab.url,
        total: summary.total,
        errors: summary.errors,
        warnings: summary.warnings,
        messages: filtered,
        pageErrors,
      };
    });
  }

  async networkRequests(auth: AuthContext, input: BrowserNetworkRequestsInput): Promise<BrowserNetworkResult> {
    return this.withActiveTab(auth, input.sessionId, async ({ state, tab }) => {
      const includeStatic = input.includeStatic ?? false;
      const filtered = includeStatic
        ? [...tab.networkRequests]
        : tab.networkRequests.filter((req) => {
            const isFailed = Boolean(req.failure || req.blocked || (req.status !== undefined && req.status >= 400));
            const isDynamic = req.resourceType === "fetch" || req.resourceType === "xhr" || req.resourceType === "document";
            return isFailed || isDynamic;
          });
      if (input.clear) {
        tab.networkRequests = [];
      }
      return {
        sessionId: state.sessionId,
        url: tab.url,
        total: filtered.length,
        requests: filtered,
      };
    });
  }

  async evaluate(auth: AuthContext, input: BrowserEvaluateInput): Promise<BrowserEvaluateResult> {
    return this.withActiveTab(auth, input.sessionId, async ({ frame, state, tab, hooks }) => {
      const res = await frame.evaluate(
        (fnSource: string, ref: string | null) => {
          const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
          return rt ? rt.evaluateFn(fnSource, ref) : null;
        },
        input.function,
        input.ref ?? null,
      );
      const ok = throwIfRuntimeError(res, "browser_evaluate");
      await drainInPageConsole(frame, tab);
      return {
        sessionId: state.sessionId,
        url: tab.url,
        value: ok.value,
        valueJson: ok.valueJson,
        ...(hooks.turnDialogs.length > 0 ? { dialogs: hooks.turnDialogs } : {}),
      };
    });
  }

  async waitFor(auth: AuthContext, input: BrowserWaitForInput): Promise<BrowserSnapshotResult> {
    if (input.time === undefined && !input.text && !input.textGone) {
      throw new FlamingoError("INVALID_QUERY", "Provide at least one of 'time', 'text', or 'textGone' to browser_wait_for.");
    }
    return this.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
      if (input.time !== undefined && input.time > 0) {
        await sleep(Math.min(input.time * 1000, 30_000));
      }
      const deadline = Date.now() + WAIT_FOR_TIMEOUT_MS;
      const pageHasText = async (needle: string): Promise<boolean> => {
        const activeFrame = await requireTargetFrame(page, tab, this.origin);
        return activeFrame
          .evaluate((n: string) => {
            const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
            return rt ? rt.hasText(n) : (document.body?.innerText || "").includes(n);
          }, needle)
          .catch(() => false);
      };

      if (input.textGone) {
        while (await pageHasText(input.textGone)) {
          if (Date.now() > deadline) {
            throw new FlamingoError(
              "INTERNAL_ERROR",
              `Timed out after ${WAIT_FOR_TIMEOUT_MS}ms waiting for text to disappear: "${input.textGone}".`,
              { retryable: true },
            );
          }
          await sleep(150);
        }
      }
      if (input.text) {
        while (!(await pageHasText(input.text))) {
          if (Date.now() > deadline) {
            throw new FlamingoError(
              "INTERNAL_ERROR",
              `Timed out after ${WAIT_FOR_TIMEOUT_MS}ms waiting for text to appear: "${input.text}".`,
              { retryable: true },
            );
          }
          await sleep(150);
        }
      }

      const nextFrame = await requireTargetFrame(page, tab, this.origin);
      await settleFrame(nextFrame, ACTION_SETTLE_MS);
      return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
    });
  }

  /* ----------------------------- Dialogs, File Upload, Resize, Roles, Tabs, Close ----------------------------- */

  async handleDialog(auth: AuthContext, input: BrowserHandleDialogInput): Promise<BrowserDialogResult> {
    const member = memberStub(this.env, auth);
    const { leaseId, state } = await this.acquireSessionLease(auth, input.sessionId);
    if (!state || state.tabs.length === 0) {
      throw new FlamingoError(
        "NOT_FOUND",
        input.sessionId
          ? `Preview browser session '${input.sessionId}' was not found or has expired.`
          : "No active preview browser session.",
        { hint: "Call browser_navigate({ databaseId, route }) (or { html }) first to open a page." },
      );
    }
    let leaseHeld = true;
    try {
      const tab = state.tabs[state.activeTabIndex]!;
      tab.dialogPolicy = {
        accept: input.accept,
        ...(input.promptText !== undefined ? { promptText: input.promptText } : {}),
      };
      await this.saveSession(auth, state, {
        leaseId,
        expectedVersion: state.version,
        releaseLease: true,
      });
      leaseHeld = false;
      return {
        sessionId: state.sessionId,
        status: "queued",
        accept: input.accept,
        ...(input.promptText !== undefined ? { promptText: input.promptText } : {}),
        note: `Next alert/confirm/prompt dialog triggered during a subsequent attached browser tool action on this tab will be ${input.accept ? "accepted" : "dismissed"}${input.promptText !== undefined ? ` with promptText=${JSON.stringify(input.promptText)}` : ""}.`,
      };
    } finally {
      if (leaseHeld) {
        await member.releasePreviewSessionLease(state.sessionId, leaseId).catch(() => {});
      }
    }
  }

  async fileUpload(auth: AuthContext, input: BrowserFileUploadInput): Promise<BrowserSnapshotResult> {
    return this.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
      const res = await frame.evaluate(
        (ref: string, files: Array<{ name: string; mimeType: string; contentBase64: string }>) => {
          const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
          return rt ? rt.uploadFiles(ref, files) : null;
        },
        input.ref,
        input.files,
      );
      throwIfRuntimeError(res, "browser_file_upload");
      const nextFrame = await requireTargetFrame(page, tab, this.origin);
      await settleFrame(nextFrame, ACTION_SETTLE_MS);
      return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
    });
  }

  async resize(auth: AuthContext, input: BrowserResizeInput): Promise<BrowserSnapshotResult> {
    return this.withActiveTab<BrowserSnapshotResult, undefined>(
      auth,
      input.sessionId,
      async ({ page, state, tab, hooks }) => {
        const nextDevice = resolvePreviewDevice({
          device: input.device ?? tab.device.device,
          width: input.width ?? (input.device ? undefined : tab.device.width),
          height: input.height ?? (input.device ? undefined : tab.device.height),
          deviceScaleFactor: input.device ? undefined : tab.device.deviceScaleFactor,
          isMobile: input.device ? undefined : tab.device.isMobile,
          hasTouch: input.device ? undefined : tab.device.hasTouch,
          userAgent: input.device ? undefined : tab.device.userAgent,
        });
        const colorScheme = input.colorScheme ?? tab.colorScheme;
        tab.device = nextDevice;
        tab.colorScheme = colorScheme;
        const appliedViaCdp = await restoreEmulationViaCdp(page, nextDevice, colorScheme);
        if (!appliedViaCdp) {
          await applyPageEmulation(page, nextDevice, colorScheme);
        }
        const nextFrame = await requireTargetFrame(page, tab, this.origin);
        await settleFrame(nextFrame, ACTION_SETTLE_MS);
        return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
      },
      {
        prepareForTab: async ({ tab }) => {
          if ((tab.mode === "draft" || tab.mode === "standalone") && tab.draftHtml !== undefined) {
            const prepared = await preparePreview(
              this.env,
              this.origin,
              auth,
              {
                databaseId: tab.databaseId,
                route: tab.route,
                html: tab.draftHtml,
                colorScheme: input.colorScheme ?? tab.colorScheme,
                hideChrome: tab.hideChrome,
                asRoles: tab.roleOverride?.asRoles,
                asUser: tab.roleOverride?.asUser,
              },
              { cookieTtlMs: PREVIEW_SESSION_KEEP_ALIVE_MS },
            );
            return { interceptedHtml: prepared.interceptedHtml, data: undefined };
          }
          return { data: undefined };
        },
      },
    );
  }

  async setRole(auth: AuthContext, input: BrowserSetRoleInput): Promise<BrowserSnapshotResult> {
    const nextOverride: PreviewBrowserRoleOverride | undefined =
      input.roles === null
        ? undefined
        : {
            asRoles: input.roles,
            ...(input.user ? { asUser: input.user } : {}),
          };

    return this.withActiveTab<BrowserSnapshotResult, PreparedPreview>(
      auth,
      input.sessionId,
      async ({ page, state, tab, hooks, preparedData: prepared }) => {
        tab.roleOverride = nextOverride;
        tab.roleInfo = prepared.roleInfo;
        tab.consoleMessages = [];
        tab.pageErrors = [];
        tab.networkRequests = [];
        tab.lastConsoleSeq = 0;
        await navigatePageToPrepared(page, this.origin, prepared, tab, hooks);
        if (tab.history && typeof tab.historyIndex === "number" && tab.history[tab.historyIndex]) {
          tab.history[tab.historyIndex] = {
            ...tab.history[tab.historyIndex]!,
            roleOverride: nextOverride,
          };
        }
        const nextFrame = await requireTargetFrame(page, tab, this.origin);
        await settleFrame(nextFrame, ACTION_SETTLE_MS);
        return captureTabSnapshot(page, nextFrame, state, tab, auth, {
          turnDialogs: hooks.turnDialogs,
          note:
            input.roles === null
              ? "Reset preview browser to the logged-in user's real identity and roles."
              : `Switched preview browser to simulated roles [${(prepared.roleInfo?.roles ?? []).join(", ")}].`,
        });
      },
      {
        skipRuntime: true,
        skipCookieRefresh: true,
        prepareForTab: async ({ tab }) => {
          if (!tab.databaseId) {
            throw new FlamingoError(
              "INVALID_QUERY",
              "Active preview tab is not viewing a database-backed hosted site.",
              { hint: "Navigate to a database page with browser_navigate({ databaseId, route }) before switching roles." },
            );
          }
          const prepared = await preparePreview(
            this.env,
            this.origin,
            auth,
            {
              databaseId: tab.databaseId,
              route: tab.route,
              html: tab.mode === "draft" ? tab.draftHtml : undefined,
              colorScheme: tab.colorScheme,
              hideChrome: tab.hideChrome,
              asRoles: nextOverride?.asRoles,
              asUser: nextOverride?.asUser,
            },
            { cookieTtlMs: PREVIEW_SESSION_KEEP_ALIVE_MS },
          );
          return {
            skipRuntime: true,
            skipCookieRefresh: true,
            interceptedHtml: prepared.interceptedHtml,
            data: prepared,
          };
        },
      },
    );
  }

  async tabs(auth: AuthContext, input: BrowserTabsInput): Promise<BrowserTabsResult> {
    if (input.action === "list") {
      const state = await this.loadActiveSession(auth, input.sessionId);
      return {
        sessionId: state.sessionId,
        activeTabIndex: state.activeTabIndex,
        tabs: buildTabSummaries(state),
      };
    }

    const member = memberStub(this.env, auth);

    if (input.action === "select") {
      const { leaseId, state } = await this.acquireSessionLease(auth, input.sessionId);
      if (!state || state.tabs.length === 0) {
        throw new FlamingoError(
          "NOT_FOUND",
          input.sessionId
            ? `Preview browser session '${input.sessionId}' was not found or has expired.`
            : "No active preview browser session.",
          { hint: "Call browser_navigate({ databaseId, route }) (or { html }) first to open a page." },
        );
      }
      let leaseHeld = true;
      try {
        if (input.index === undefined || !Number.isInteger(input.index) || input.index < 0 || input.index >= state.tabs.length) {
          throw new FlamingoError(
            "INVALID_QUERY",
            `Tab index '${input.index}' is out of range (0..${state.tabs.length - 1}).`,
            { hint: "Call browser_tabs({ action: 'list' }) to see valid tab indices." },
          );
        }
        state.activeTabIndex = input.index;
        await this.saveSession(auth, state, {
        leaseId,
        expectedVersion: state.version,
        releaseLease: true,
      });
        leaseHeld = false;
      } finally {
        if (leaseHeld) {
          await member.releasePreviewSessionLease(state.sessionId, leaseId).catch(() => {});
        }
      }
      const snap = await this.withActiveTab(auth, state.sessionId, async ({ page, frame, state: s, tab, hooks }) => {
        if (typeof page.bringToFront === "function") await page.bringToFront().catch(() => {});
        return captureTabSnapshot(page, frame, s, tab, auth, { turnDialogs: hooks.turnDialogs });
      });
      const updated = await this.loadActiveSession(auth, state.sessionId);
      return {
        sessionId: updated.sessionId,
        activeTabIndex: updated.activeTabIndex,
        tabs: buildTabSummaries(updated),
        snapshot: snap.snapshot,
        url: snap.url,
        title: snap.title,
        role: snap.role,
      };
    }

    if (input.action === "new") {
      const { leaseId, state } = await this.acquireSessionLease(auth, input.sessionId);
      if (!state || state.tabs.length === 0) {
        throw new FlamingoError(
          "NOT_FOUND",
          input.sessionId
            ? `Preview browser session '${input.sessionId}' was not found or has expired.`
            : "No active preview browser session.",
          { hint: "Call browser_navigate({ databaseId, route }) (or { html }) first to open a page." },
        );
      }
      let leaseHeld = true;
      let browser: Browser | undefined;
      let createdContext: BrowserContext | null = null;
      let createdPage: Page | null = null;
      try {
        if (state.tabs.length >= MAX_TABS_PER_PREVIEW_SESSION) {
          throw new FlamingoError(
            "INVALID_QUERY",
            `Preview browser sessions are limited to ${MAX_TABS_PER_PREVIEW_SESSION} open tabs.`,
            { hint: "Close an unused tab with browser_tabs({ action: 'close', index }) before opening another." },
          );
        }
        const hasTarget = Boolean(input.databaseId || input.html !== undefined || input.url || input.route !== undefined);
        const activeTab = state.tabs[state.activeTabIndex]!;
        let prepared: PreparedPreview | undefined;
        let targetHtml: string | undefined;
        let roleOverride: PreviewBrowserRoleOverride | undefined;

        if (hasTarget) {
          const target = parseNavigateTarget(this.origin, auth, input, activeTab);
          validateDraftHtmlSize(target.html);
          targetHtml = target.html;
          roleOverride =
            input.asRoles !== undefined || input.asUser !== undefined
              ? { asRoles: input.asRoles, asUser: input.asUser }
              : undefined;
          prepared = await preparePreview(
            this.env,
            this.origin,
            auth,
            {
              databaseId: target.databaseId,
              route: target.route,
              html: target.html,
              colorScheme: activeTab.colorScheme,
              hideChrome: activeTab.hideChrome,
              asRoles: roleOverride?.asRoles,
              asUser: roleOverride?.asUser,
            },
            { cookieTtlMs: PREVIEW_SESSION_KEEP_ALIVE_MS },
          );
        }

        const { binding, isExternalCdp } = resolveBrowserBinding(this.env);
        browser = await this.connector.reconnect(binding, {
          cdpSessionId: state.cdpSessionId,
          isExternalCdp: state.backendKind === "external_cdp" || isExternalCdp,
        });
        const created = await createIsolatedTabPage(browser);
        const page = created.page;
        createdContext = created.context;
        createdPage = page;
        const newTab: PreviewBrowserTabState = {
          tabId: createId("session"),
          targetId: getPageTargetId(page),
          ...(created.browserContextId ? { browserContextId: created.browserContextId } : {}),
          mode: prepared?.mode ?? "blank",
          databaseId: prepared?.databaseId,
          route: prepared?.routeDisplay,
          siteUrl: prepared?.siteUrl,
          framed: prepared?.framed ?? false,
          sandboxBase: prepared?.sandboxBase,
          device: activeTab.device,
          colorScheme: activeTab.colorScheme,
          hideChrome: activeTab.hideChrome,
          roleOverride,
          roleInfo: prepared?.roleInfo ?? defaultRoleInfo(auth),
          title: "",
          url: prepared?.siteUrl ?? prepared?.targetUrl ?? "about:blank",
          consoleMessages: [],
          pageErrors: [],
          networkRequests: [],
          draftHtml: targetHtml,
        };
        state.tabs.push(newTab);
        state.activeTabIndex = state.tabs.length - 1;
        await applyPageEmulation(page, newTab.device, newTab.colorScheme);
        await page.evaluate((name: string) => {
          window.name = name;
        }, `${TAB_NAME_PREFIX}${newTab.tabId}`).catch(() => {});

        let snapshot: string | undefined;
        if (prepared) {
          const hooks = await attachTurnHooks(page, new URL(this.origin), newTab, prepared.interceptedHtml);
          try {
            await navigatePageToPrepared(page, this.origin, prepared, newTab, hooks);
            recordTabHistory(newTab, {
              mode: prepared.mode,
              databaseId: prepared.databaseId,
              route: prepared.routeDisplay,
              siteUrl: prepared.siteUrl,
              framed: prepared.framed,
              roleOverride,
              draftHtml: targetHtml,
            });
            const frame = await requireTargetFrame(page, newTab, this.origin);
            const snap = await captureTabSnapshot(page, frame, state, newTab, auth, { turnDialogs: hooks.turnDialogs });
            snapshot = snap.snapshot;
          } finally {
            hooks.detach();
          }
        }
        await this.saveSession(auth, state, {
        leaseId,
        expectedVersion: state.version,
        releaseLease: true,
      });
        leaseHeld = false;
        createdContext = null;
        createdPage = null;
        return {
          sessionId: state.sessionId,
          activeTabIndex: state.activeTabIndex,
          tabs: buildTabSummaries(state),
          ...(snapshot !== undefined ? { snapshot } : {}),
          url: newTab.url,
          title: newTab.title,
          role: newTab.roleInfo,
        };
      } catch (err) {
        if (createdContext) {
          await createdContext.close().catch(() => {});
        } else if (createdPage && typeof createdPage.close === "function") {
          await createdPage.close().catch(() => {});
        }
        throw mapBrowserError(err);
      } finally {
        if (leaseHeld) {
          await member.releasePreviewSessionLease(state.sessionId, leaseId).catch(() => {});
        }
        await disconnectBrowser(browser);
      }
    }

    // action === "close": acquire lease FIRST so last-tab detection and disposal are atomic.
    const { leaseId, state } = await this.acquireSessionLease(auth, input.sessionId);
    if (!state || state.tabs.length === 0) {
      throw new FlamingoError(
        "NOT_FOUND",
        input.sessionId
          ? `Preview browser session '${input.sessionId}' was not found or has expired.`
          : "No active preview browser session.",
        { hint: "Call browser_navigate({ databaseId, route }) (or { html }) first to open a page." },
      );
    }
    let leaseHeld = true;
    const idx = input.index ?? state.activeTabIndex;
    if (!Number.isInteger(idx) || idx < 0 || idx >= state.tabs.length) {
      await member.releasePreviewSessionLease(state.sessionId, leaseId).catch(() => {});
      throw new FlamingoError(
        "INVALID_QUERY",
        `Tab index '${idx}' is out of range (0..${state.tabs.length - 1}).`,
      );
    }
    if (state.tabs.length === 1) {
      await this.closeLeasedSession(auth, state, leaseId);
      leaseHeld = false;
      return { sessionId: state.sessionId, activeTabIndex: -1, tabs: [] };
    }

    const { binding, isExternalCdp } = resolveBrowserBinding(this.env);
    let browser: Browser | undefined;
    try {
      browser = await this.connector.reconnect(binding, {
        cdpSessionId: state.cdpSessionId,
        isExternalCdp: state.backendKind === "external_cdp" || isExternalCdp,
      });
      const targetTab = state.tabs[idx]!;
      const resolved = await resolveTabContextAndPage(browser, state, targetTab).catch((err) => {
        if (isPermanentSessionGoneError(err)) return { context: null, page: null };
        throw err;
      });
      const remainingShareContext =
        targetTab.browserContextId !== undefined &&
        state.tabs.some((t, i) => i !== idx && t.browserContextId === targetTab.browserContextId);
      if (resolved.context && targetTab.browserContextId && !remainingShareContext) {
        try {
          await resolved.context.close();
        } catch (err) {
          if (!isPermanentSessionGoneError(err)) throw err;
        }
      } else if (resolved.page && typeof resolved.page.close === "function") {
        try {
          await resolved.page.close();
        } catch (err) {
          if (!isPermanentSessionGoneError(err)) throw err;
        }
      }
      state.tabs.splice(idx, 1);
      if (idx < state.activeTabIndex) {
        state.activeTabIndex -= 1;
      } else if (state.activeTabIndex >= state.tabs.length) {
        state.activeTabIndex = state.tabs.length - 1;
      }
      await this.saveSession(auth, state, {
        leaseId,
        expectedVersion: state.version,
        releaseLease: true,
      });
      leaseHeld = false;
      return {
        sessionId: state.sessionId,
        activeTabIndex: state.activeTabIndex,
        tabs: buildTabSummaries(state),
      };
    } catch (err) {
      throw mapBrowserError(err);
    } finally {
      if (leaseHeld) {
        await member.releasePreviewSessionLease(state.sessionId, leaseId).catch(() => {});
      }
      await disconnectBrowser(browser);
    }
  }

  private async closeLeasedSession(
    auth: AuthContext,
    state: PreviewBrowserSessionState,
    leaseId: string,
  ): Promise<void> {
    const member = memberStub(this.env, auth);
    let leaseHeld = true;
    let browser: Browser | undefined;
    try {
      const { binding, isExternalCdp } = resolveBrowserBinding(this.env);
      try {
        browser = await this.connector.reconnect(binding, {
          cdpSessionId: state.cdpSessionId,
          isExternalCdp: state.backendKind === "external_cdp" || isExternalCdp,
        });
        const contextIds = new Set<string>();
        if (state.browserContextId) contextIds.add(state.browserContextId);
        for (const tab of state.tabs) {
          if (tab.browserContextId) contextIds.add(tab.browserContextId);
        }
        if (state.backendKind === "external_cdp") {
          const contexts = typeof browser.browserContexts === "function" ? browser.browserContexts() : [];
          for (const ctxId of contextIds) {
            const ctx = contexts.find((c) => c.id === ctxId);
            if (ctx) {
              try {
                await ctx.close();
              } catch (err) {
                if (!isPermanentSessionGoneError(err)) throw err;
              }
            }
          }
          await disconnectBrowser(browser);
          browser = undefined;
        } else {
          try {
            await browser.close();
          } catch (err) {
            if (!isPermanentSessionGoneError(err)) throw err;
          }
          browser = undefined;
        }
      } catch (err) {
        if (!isPermanentSessionGoneError(err)) {
          throw mapBrowserError(err);
        }
      }

      await member.deletePreviewSession(state.sessionId, { leaseId, expectedVersion: state.version });
      leaseHeld = false;
    } finally {
      if (leaseHeld) {
        await member.releasePreviewSessionLease(state.sessionId, leaseId).catch(() => {});
      }
      await disconnectBrowser(browser);
    }
  }

  async close(auth: AuthContext, input: BrowserSessionInput = {}): Promise<BrowserCloseResult> {
    const { leaseId, state } = await this.acquireSessionLease(auth, input.sessionId);
    if (!state) {
      return { closed: false };
    }
    await this.closeLeasedSession(auth, state, leaseId);
    return { closed: true, sessionId: state.sessionId };
  }
}
