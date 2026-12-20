import type { Frame, Page } from "@cloudflare/puppeteer";
import {
  doNames,
  FlamingoError,
  renderSiteThemeHeadMarkup,
  resolveShellBackgroundCss,
  toFlamingoError,
  type AuthContext,
  type BrowserRoleInfo,
  type OrgOverview,
  type OrgThemeRecord,
  type PagePreviewInput,
} from "@flamingo/protocol";
import { assertDatabaseGrant } from "../../auth.ts";
import type { Env } from "../../env.ts";
import { injectSandboxBootstrap, renderShell } from "../pages.ts";
import { mintSitePreviewToken } from "../preview-token.ts";
import { mintSandboxToken } from "../sandbox-token.ts";
import { SANDBOX_RESOURCE_HEADERS, sandboxCsp, shellCsp } from "../security.ts";
import { SITE_FRAME_ELEMENT_ID, type ShellConfig } from "../shell-config.ts";
import { resolvePreviewAuth, resolveViewerName, shellCachePartition } from "../viewer.ts";

export const MAX_CAPTURE_HEIGHT = 12_000;
export const NAVIGATION_TIMEOUT_MS = 20_000;
const FRAME_WAIT_TIMEOUT_MS = 10_000;
const FONTS_WAIT_TIMEOUT_MS = 2_000;
export const STANDALONE_PREVIEW_PATH = "/__flamingo/preview";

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
  if (err instanceof Error && err.message.trim().startsWith("{")) {
    const unwrapped = toFlamingoError(err);
    if (unwrapped.code !== "INTERNAL_ERROR" || unwrapped.message !== err.message) {
      return unwrapped;
    }
  }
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
      orgStub.getOverview(auth),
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
      viewerIsOwner: roleInfo.isOwner,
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
