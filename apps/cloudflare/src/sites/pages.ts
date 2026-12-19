import {
  doNames,
  FlamingoError,
  renderShellThemeHeadMarkup,
  renderSiteThemeHeadMarkup,
  resolveOrgTheme,
  resolveShellBackgroundCss,
  SANDBOX_URL_IN_TEXT,
  SITE_APPEARANCE_MESSAGE,
  SITE_LOCATION_MESSAGE,
  SITE_OPEN_LINK_MESSAGE,
  SITE_READY_MESSAGE,
  SITE_LOAD_BRIDGE_MESSAGE,
  SITE_LOG_MESSAGE,
  MAX_LOG_MESSAGE_LENGTH,
  SITE_UNLOAD_MESSAGE,
  toFlamingoError,
  type AuthContext,
  type OrgThemeRecord,
  type PageThemeMode,
} from "@flamingo/protocol";
import { isDatabaseOwner } from "@flamingo/core";
import type { Env } from "../env.ts";
import { assetStore } from "../asset-store.ts";
import type { ResolvedSitePage } from "../dos/database-do.ts";
import { htmlPage } from "../html-page.ts";
import { jsonError } from "../http.ts";
import { PAGE_BRIDGE_SCRIPT_URL, SHELL_SCRIPT_URL } from "./bundles.ts";
import { ServerTiming } from "../lib/server-timing.ts";
import {
  formatSiteUrl,
  resolvePrimaryOrigin,
  resolveSessionCookieDomain,
} from "../lib/site-url.ts";
import { databaseRoles } from "../auth.ts";
import { listEffectiveExtensions } from "../extensions.ts";
import { mintExtSandboxToken } from "./extensions.ts";
import { parseSiteRoute, resolveSlugSiteTarget, type ResolvedSiteTarget } from "./routing.ts";
import { mintSandboxToken, readSandboxToken } from "./sandbox-token.ts";
import { SANDBOX_RESOURCE_HEADERS, sandboxCsp, shellCsp, SITE_SANDBOX_FLAGS } from "./security.ts";
import {
  SANDBOX_EXPIRED_MESSAGE,
  SHELL_CONFIG_ELEMENT_ID,
  SITE_FRAME_ELEMENT_ID,
  type ShellConfig,
  type ShellExtensionMount,
} from "./shell-config.ts";
import {
  currentSiteAuth,
  resolveSiteViewer,
  resolveViewerName,
  shellCachePartition,
  SiteViewerAuthError,
} from "./viewer.ts";

/**
 * Hosted sites (`flamingo:pages`):
 * - `https://<orgSlug>.<SITE_SUBDOMAIN_BASE>/<appSlug>/<route>`: clean org-subdomain shell.
 * - `/s/<orgSlug>/<appSlug>/<route>`: zero-config short-path shell (localhost & self-hosted).
 * - `/sites/<orgId>/<databaseId>/<route>`: permanent canonical immutable shell fallback.
 * - `/sandbox/<token>/<route>`: the site's own files, served with an opaque-origin sandbox CSP.
 */

export async function handleSitePageRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const parsed = parseSiteRoute(url, env.SITE_SUBDOMAIN_BASE);
  if (!parsed) {
    if (url.pathname === "/s" || url.pathname.startsWith("/s/")) {
      return new Response("Site not found", {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    return null;
  }

  const timing = new ServerTiming();
  let response: Response;
  if (parsed.kind === "sandbox") {
    response = await serveSandbox(request, env, parsed.token, parsed.route, url.search, timing);
  } else if (parsed.kind === "canonical") {
    response = await serveShell(
      request,
      env,
      url,
      {
        orgId: parsed.orgId,
        databaseId: parsed.databaseId,
        route: parsed.route,
        siteBase: parsed.siteBase,
        isSubdomain: false,
      },
      timing,
    );
  } else {
    const primaryOrigin = resolvePrimaryOrigin(env, url);
    const target = await timing.measure("route", () => resolveSlugSiteTarget(env, parsed, primaryOrigin));
    if (!target) {
      response = new Response("Site not found", {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    } else {
      response = await serveShell(request, env, url, target, timing);
    }
  }
  timing.mark("total");
  response.headers.set("Server-Timing", timing.header());
  return response;
}

function databaseStub(env: Env, orgId: string, databaseId: string) {
  return env.DATABASE_DO.getByName(doNames.database(orgId, databaseId));
}

function loadTheme(env: Env, orgId: string, timing: ServerTiming) {
  return timing.measure("theme", () =>
    env.ORG_DO.getByName(doNames.org(orgId)).getOrgThemeState() as Promise<{ record: OrgThemeRecord | null; version: number }>,
  );
}

function loadExtensions(env: Env, orgId: string, databaseId: string, timing: ServerTiming) {
  return timing.measure("extensions", () => listEffectiveExtensions(env, orgId, databaseId)).catch(() => []);
}

function isHtml(contentType: string): boolean {
  return contentType.toLowerCase().includes("text/html");
}

async function serveShell(
  request: Request,
  env: Env,
  url: URL,
  site: ResolvedSiteTarget,
  timing: ServerTiming,
): Promise<Response> {
  const primaryOrigin = resolvePrimaryOrigin(env, url);
  let viewer: Awaited<ReturnType<typeof resolveSiteViewer>>;
  try {
    viewer = await timing.measure("viewer", () => resolveSiteViewer(env, request, site, { refresh: true }));
  } catch (err) {
    const setCookie = err instanceof SiteViewerAuthError ? err.setCookie : [];
    const flg = err instanceof SiteViewerAuthError ? err.error : toFlamingoError(err);
    const acceptsHtml = (request.headers.get("Accept") ?? "").includes("text/html");
    if (flg.code === "UNAUTHENTICATED" && acceptsHtml && env.BOUNCER_ISSUER) {
      const loginUrl = new URL("/auth/login", primaryOrigin);
      const primaryCookieDomain = resolveSessionCookieDomain(env, new URL(primaryOrigin));
      const canReturnToSubdomain = Boolean(
        primaryCookieDomain && resolveSessionCookieDomain(env, url) === primaryCookieDomain,
      );
      const returnTo =
        site.isSubdomain && url.origin !== primaryOrigin
          ? canReturnToSubdomain
            ? `${url.origin}${url.pathname}${url.search}`
            : `${formatSiteUrl(
                {},
                {
                  origin: "",
                  orgId: site.orgId,
                  orgSlug: site.orgSlug,
                  databaseId: site.databaseId,
                  dbSlug: site.redirectFrom ?? site.dbSlug,
                  route: site.route,
                },
              )}${url.search}`
          : `${url.pathname}${url.search}`;
      loginUrl.searchParams.set("return_to", returnTo);
      const redirectHeaders = new Headers({ Location: loginUrl.toString(), "Cache-Control": "no-store" });
      for (const cookie of setCookie) redirectHeaders.append("Set-Cookie", cookie);
      return new Response(null, { status: 302, headers: redirectHeaders });
    }
    if (flg.code === "ORG_MISMATCH" && acceptsHtml) {
      const consoleHref = site.isSubdomain && url.origin !== primaryOrigin ? `${primaryOrigin}/` : "/";
      const res = htmlPage({
        title: "Organization access required",
        status: flg.status,
        body: `<h1>Organization access required</h1><p>${escapeHtml(flg.message)}</p><p>${escapeHtml(flg.hint)}</p><p><a href="${escapeHtml(consoleHref)}">Open Flamingo Console</a></p>`,
      });
      if (setCookie.length === 0) return res;
      const out = new Response(res.body, res);
      for (const cookie of setCookie) out.headers.append("Set-Cookie", cookie);
      return out;
    }
    const errHeaders = new Headers({ "Cache-Control": "no-store" });
    for (const cookie of setCookie) errHeaders.append("Set-Cookie", cookie);
    return jsonError(flg, errHeaders);
  }
  const { auth, session, setCookie, previewHideChrome } = viewer;
  if (site.redirectFrom) {
    const redirectPath = site.route ? `${site.siteBase}/${site.route}` : `${site.siteBase}/`;
    const redirectHeaders = new Headers({
      Location: `${redirectPath}${url.search}`,
      "Cache-Control": "no-store",
    });
    for (const cookie of setCookie) redirectHeaders.append("Set-Cookie", cookie);
    return new Response(null, { status: 308, headers: redirectHeaders });
  }
  const db = databaseStub(env, site.orgId, site.databaseId);
  let page: ResolvedSitePage | null;
  try {
    page = await timing.measure("page", () => db.resolveSitePage(auth, site.route));
  } catch (err) {
    if (setCookie.length > 0) {
      const errHeaders = new Headers({ "Cache-Control": "no-store" });
      for (const cookie of setCookie) errHeaders.append("Set-Cookie", cookie);
      return jsonError(err, errHeaders);
    }
    throw err;
  }
  if (!page) {
    const notFoundHeaders = new Headers({ "Content-Type": "text/plain; charset=utf-8" });
    if (setCookie.length > 0) {
      notFoundHeaders.set("Cache-Control", "no-store");
      for (const cookie of setCookie) notFoundHeaders.append("Set-Cookie", cookie);
    }
    return new Response("Page not found", { status: 404, headers: notFoundHeaders });
  }

  if (page.redirectTo) {
    const redirectHeaders = new Headers({
      Location: `${site.siteBase}${page.redirectTo}${url.search}`,
      "Cache-Control": "no-store",
    });
    for (const cookie of setCookie) redirectHeaders.append("Set-Cookie", cookie);
    return new Response(null, { status: 308, headers: redirectHeaders });
  }

  const sandboxBase = `/sandbox/${await mintSandboxToken(env, auth, site.databaseId)}`;
  const sandboxUrl = `${sandboxBase}/${site.route}${url.search}`;
  const headers = new Headers({ "Cache-Control": "no-store", "Referrer-Policy": "same-origin" });
  for (const cookie of setCookie) headers.append("Set-Cookie", cookie);

  // A site's files (scripts, images) opened directly are served from the sandbox.
  if (!isHtml(page.contentType)) {
    headers.set("Location", sandboxUrl);
    return new Response(null, { status: 302, headers });
  }

  const siteBase = site.siteBase;
  const apiBase = `/v1/orgs/${encodeURIComponent(site.orgId)}/dbs/${encodeURIComponent(site.databaseId)}`;
  const themeMode: PageThemeMode = page.themeMode ?? "inherit";
  const trackMemberOpen =
    request.method === "GET" &&
    !previewHideChrome &&
    !auth.roleSimulation &&
    !session?.impersonating &&
    auth.principalType === "user" &&
    Boolean(auth.uid);
  const canStar =
    !previewHideChrome &&
    !auth.roleSimulation &&
    auth.principalType === "user" &&
    Boolean(auth.uid) &&
    Boolean(session);
  // Only authorized HTML requests need shell metadata or may seed default extensions.
  const [themeState, viewerName, viewerDbRoles, effectiveExtensions, siteCtx, memberDbState] = await Promise.all([
    loadTheme(env, site.orgId, timing),
    timing.measure("name", () => resolveViewerName(env, auth, session?.name ?? null)),
    auth.roleSimulation ? auth.dbRoles : timing.measure("roles", () => databaseRoles(env, auth, site.databaseId)),
    previewHideChrome ? [] : loadExtensions(env, site.orgId, site.databaseId, timing),
    !previewHideChrome
      ? timing.measure("context", () => db.getSiteContext(auth)).catch(() => null)
      : null,
    trackMemberOpen || canStar
      ? timing.measure("workspace", () => {
          const member = env.MEMBER_DO.getByName(doNames.member(site.orgId, auth.uid!));
          return trackMemberOpen
            ? member.recordDatabaseOpen({ databaseId: site.databaseId, surface: "site" })
            : member.getDatabaseWorkspaceState(site.databaseId);
        }).catch(() => null)
      : null,
  ]);
  const mountedExtensions = await Promise.all(
    effectiveExtensions.map(async (ext): Promise<ShellExtensionMount> => {
      const extToken = await mintExtSandboxToken(env, {
        sha256: ext.sha256,
        extensionId: ext.id,
        orgId: site.orgId,
        databaseId: site.databaseId,
        themeMode,
        auth,
      });
      return {
        id: ext.id,
        namespace: ext.namespace,
        sha256: ext.sha256,
        sandboxBase: `/sandbox-ext/${extToken}`,
        manifest: ext.manifest,
      };
    }),
  );
  const resolvedTheme =
    themeMode === "none" ? null : resolveOrgTheme(themeMode === "flamingo" ? null : themeState.record);
  const viewerIsOwner = isDatabaseOwner({ ...auth, dbRoles: viewerDbRoles });
  const cachePartition = shellCachePartition(auth);
  const config: ShellConfig = {
    orgId: site.orgId,
    databaseId: site.databaseId,
    databaseName: page.databaseName,
    viewer: viewerOf(auth, viewerName),
    viewerHandle: mountedExtensions.length ? siteCtx?.currentUser?.handle ?? null : null,
    viewerIsOwner,
    chrome: !page.hideChrome && !previewHideChrome,
    ...(canStar ? { starred: Boolean(memberDbState?.starred) } : {}),
    ...(resolvedTheme ? { appearance: resolvedTheme.appearance } : {}),
    ...(mountedExtensions.length > 0 ? { extensions: mountedExtensions } : {}),
    ...(cachePartition ? { cachePartition } : {}),
    siteBase,
    sandboxBase,
    apiBase,
    realtimeUrl: `${url.origin.replace(/^http/, "ws")}${apiBase}/realtime`,
  };
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Content-Security-Policy", shellCsp(url));
  headers.set("X-Content-Type-Options", "nosniff");
  const shellBg = resolveShellBackgroundCss(themeState.record, themeMode);
  const shellThemeMarkup = renderShellThemeHeadMarkup(themeState.record, themeMode);
  const canonicalUrl = formatSiteUrl(env, {
    origin: primaryOrigin,
    orgId: site.orgId,
    orgSlug: site.orgSlug,
    databaseId: site.databaseId,
    dbSlug: site.dbSlug,
    route: site.route,
  });
  return new Response(
    request.method === "HEAD" ? null : renderShell(config, sandboxUrl, shellBg, shellThemeMarkup, canonicalUrl, page.title),
    { headers },
  );
}

function viewerOf(auth: AuthContext, name: string | null): ShellConfig["viewer"] {
  return { uid: auth.uid!, name, principalType: auth.principalType };
}

export function renderShell(
  config: ShellConfig,
  sandboxUrl: string,
  shellBg: { background: string; lightBackground?: string } = {
    background: config.chrome ? "#0f101a" : "#fff",
  },
  shellThemeMarkup = "",
  canonicalUrl?: string,
  pageTitle?: string,
): string {
  const trimmedPageTitle = pageTitle?.trim();
  const displayTitle =
    trimmedPageTitle && trimmedPageTitle.toLowerCase() !== config.databaseName.trim().toLowerCase()
      ? `${trimmedPageTitle} · ${config.databaseName}`
      : (trimmedPageTitle || config.databaseName);
  const title = escapeHtml(displayTitle);
  const canonicalTag = canonicalUrl ? `\n<link rel="canonical" href="${escapeHtml(canonicalUrl)}">` : "";
  const lightRule = shellBg.lightBackground
    ? `@media (prefers-color-scheme: light) { html:not([data-flamingo-appearance="dark"]), html:not([data-flamingo-appearance="dark"]) body { background: ${shellBg.lightBackground}; } }\n` +
      `html[data-flamingo-appearance="light"], html[data-flamingo-appearance="light"] body { background: ${shellBg.lightBackground}; }\n` +
      `html[data-flamingo-appearance="dark"], html[data-flamingo-appearance="dark"] body { background: ${shellBg.background}; }\n`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">${canonicalTag}
<link rel="preload" as="script" href="${SHELL_SCRIPT_URL}" fetchpriority="high">
<link rel="icon" href="/favicon-192x192.png?v=2" sizes="192x192" type="image/png">
<link rel="icon" href="/favicon-32x32.png?v=2" sizes="32x32" type="image/png">
<link rel="icon" href="/favicon.ico?v=2" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=2">
<title>${title}</title>
${shellThemeMarkup}
<style>
html, body { margin: 0; height: 100%; height: 100dvh; overflow: hidden; background: ${shellBg.background}; }
${lightRule}#${SITE_FRAME_ELEMENT_ID} {
  position: fixed; left: 0; right: 0; bottom: 0; top: var(--flamingo-chrome-height, 0px);
  width: 100%; height: calc(100% - var(--flamingo-chrome-height, 0px)); border: 0; display: block;
  transition: width 180ms cubic-bezier(0.2, 0, 0, 1);
}
@media (min-width: 820px) {
  #${SITE_FRAME_ELEMENT_ID} {
    width: calc(100% - var(--flamingo-ext-sidebar-width, 0px));
  }
}
</style>
</head>
<body>
<iframe id="${SITE_FRAME_ELEMENT_ID}" title="${title}" sandbox="${SITE_SANDBOX_FLAGS}" allow="clipboard-write; fullscreen" data-src="${escapeHtml(sandboxUrl)}"></iframe>
<script type="application/json" id="${SHELL_CONFIG_ELEMENT_ID}">${jsonForScript(config)}</script>
<script src="${SHELL_SCRIPT_URL}" defer></script>
</body>
</html>
`;
}

async function serveSandbox(
  request: Request,
  env: Env,
  token: string,
  route: string,
  search: string,
  timing: ServerTiming,
): Promise<Response> {
  const headers = new Headers({ ...SANDBOX_RESOURCE_HEADERS, "Content-Security-Policy": sandboxCsp() });
  const sandbox = await timing.measure("token", () => readSandboxToken(env, token));
  if (!sandbox) {
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Cache-Control", "no-store");
    return new Response(expiredSandboxHtml(), { status: 403, headers });
  }

  let page: ResolvedSitePage | null;
  try {
    const auth = await timing.measure("auth", () => currentSiteAuth(env, sandbox.auth, sandbox.databaseId));
    page = await timing.measure("page", () =>
      databaseStub(env, sandbox.orgId, sandbox.databaseId).resolveSitePage(auth, route),
    );
  } catch (err) {
    headers.set("Cache-Control", "no-store");
    return jsonError(err, headers);
  }
  if (!page) {
    headers.set("Content-Type", "text/plain; charset=utf-8");
    return new Response("Page not found", { status: 404, headers });
  }
  if (page.redirectTo) {
    headers.set("Location", `/sandbox/${encodeURIComponent(token)}${page.redirectTo}${search}`);
    headers.set("Cache-Control", "no-store");
    return new Response(null, { status: 308, headers });
  }

  const inject = isHtml(page.contentType);
  const themeMode: PageThemeMode = page.themeMode ?? "inherit";
  // Use the resolved content type, since even a .js URL can match an HTML SPA fallback.
  // Start R2 alongside HTML metadata unless a conditional request could avoid the read.
  const object = page.object;
  const readAsset = () => timing.measure("asset", () => assetStore(env).get(object!));
  const conditional = request.headers.get("If-None-Match");
  const metadata = await Promise.all([
    inject && themeMode === "inherit" ? loadTheme(env, sandbox.orgId, timing) : { record: null, version: 0 },
    inject ? loadExtensions(env, sandbox.orgId, sandbox.databaseId, timing) : [],
    object && !conditional ? readAsset() : undefined,
  ]).catch((err) => {
    headers.set("Cache-Control", "no-store");
    return jsonError(err, headers);
  });
  if (metadata instanceof Response) return metadata;
  const [themeState, effectiveExtensions, asset] = metadata;
  const themeTag = themeMode === "none" ? "n" : themeMode === "flamingo" ? "f" : `t${themeState.version}`;
  const injectPageBridge =
    inject &&
    effectiveExtensions.some((ext) => ext.manifest.permissions.some((p) => p.startsWith("page:")));
  const etag = inject
    ? page.etag.replace(/"$/, `-sandbox6-${themeTag}${injectPageBridge ? "-pb1" : ""}"`)
    : page.etag;
  headers.set("ETag", etag);
  headers.set("Cache-Control", page.cacheControl);
  if (conditional === etag) {
    return new Response(null, { status: 304, headers });
  }
  headers.set("Content-Type", page.contentType);

  let body: ReadableStream | string;
  if (object) {
    const obj = conditional ? await readAsset() : asset;
    if (!obj?.body) {
      headers.delete("ETag");
      headers.set("Cache-Control", "no-store");
      headers.set("Content-Type", "application/json");
      return jsonError(
        new FlamingoError("NOT_FOUND", `The file of the page at '/${route}' is missing from storage.`, {
          details: { route: `/${route}` },
          hint: "Publish the page again (pages push, or write its flamingo:pages document with a new file).",
        }),
        headers,
      );
    }
    body = inject ? await new Response(obj.body).text() : obj.body;
  } else {
    body = page.body ?? "";
  }
  if (request.method === "HEAD") return new Response(null, { headers });
  if (inject && typeof body === "string") {
    const sandboxBase = `/sandbox/${token}`;
    const siteBase = `/sites/${encodeURIComponent(sandbox.orgId)}/${encodeURIComponent(sandbox.databaseId)}`;
    const themeMarkup = renderSiteThemeHeadMarkup(themeState.record, themeMode);
    body = injectSandboxBootstrap(body, { siteBase, sandboxBase, pageBridge: injectPageBridge }, themeMarkup);
  }
  return new Response(body, { headers });
}

/**
 * Script added to every sandboxed HTML page, before the page's own scripts:
 * - opened directly (not framed by the shell): go to the shell URL instead;
 * - framed: report the page's location and title to the shell, which mirrors them in the
 *   address bar (including client-side routing via the History API).
 */
export function injectSandboxBootstrap(
  html: string,
  bases: { siteBase: string; sandboxBase: string; pageBridge?: boolean },
  themeMarkup = "",
): string {
  const pageBridgeTag = bases.pageBridge
    ? `<script src="${PAGE_BRIDGE_SCRIPT_URL}" defer></script>`
    : "";
  const script = `<script>(() => {
  const SITE_BASE = ${JSON.stringify(bases.siteBase)};
  const SANDBOX_BASE = ${JSON.stringify(bases.sandboxBase)};
  const route = () => (location.pathname.startsWith(SANDBOX_BASE) ? location.pathname.slice(SANDBOX_BASE.length) : location.pathname) || "/";
  if (window.top === window) {
    location.replace(SITE_BASE + route() + location.search + location.hash);
    return;
  }
  const shellOrigin = new URL(location.href).origin;
  let bridgeLoaded = ${Boolean(bases.pageBridge)};
  const send = (message) => parent.postMessage({ ...message, sandboxBase: SANDBOX_BASE }, shellOrigin);
  addEventListener("message", (event) => {
    if (event.source !== parent || event.origin !== shellOrigin) return;
    const msg = event.data;
    if (!msg || msg.sandboxBase !== SANDBOX_BASE) return;
    if (!bridgeLoaded && msg.type === ${JSON.stringify(SITE_LOAD_BRIDGE_MESSAGE)}) {
      bridgeLoaded = true;
      const script = document.createElement("script");
      script.src = ${JSON.stringify(PAGE_BRIDGE_SCRIPT_URL)};
      document.head.append(script);
    }
    if (msg.type !== ${JSON.stringify(SITE_APPEARANCE_MESSAGE)}) return;
    if (msg.appearance === "dark" || msg.appearance === "light") {
      document.documentElement.dataset.flamingoAppearance = msg.appearance;
    } else {
      delete document.documentElement.dataset.flamingoAppearance;
    }
  });
  // Console output and uncaught errors go to the database log (the shell batches and sends them).
  const describe = (value) => {
    if (typeof value === "string") return value;
    if (value instanceof Error) return value.stack || String(value);
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  };
  // Built from the pattern's source: a regex literal written here would lose its backslashes to this template.
  const SANDBOX_URL = new RegExp(${JSON.stringify(SANDBOX_URL_IN_TEXT.source)}, "g");
  const stripSandbox = (value) => String(value).replace(SANDBOX_URL, (_m, slash) => slash || "/");
  const log = (level, message, stack) =>
    send({ type: ${JSON.stringify(SITE_LOG_MESSAGE)}, entry: { level, message: stripSandbox(message).slice(0, ${MAX_LOG_MESSAGE_LENGTH}), route: route(), ...(stack ? { stack: stripSandbox(stack).slice(0, ${MAX_LOG_MESSAGE_LENGTH}) } : {}) } });
  for (const [method, level] of [["debug", "debug"], ["log", "info"], ["info", "info"], ["warn", "warn"], ["error", "error"]]) {
    const original = console[method];
    console[method] = function (...args) {
      try {
        log(level, args.map(describe).join(" "));
      } catch {}
      return original.apply(this, args);
    };
  }
  addEventListener("error", (event) => {
    const error = event.error;
    log("error", error instanceof Error ? error.message : event.message || "Uncaught error", error instanceof Error ? error.stack : event.filename ? event.filename + ":" + event.lineno + ":" + event.colno : undefined);
  });
  addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    log("error", "Unhandled rejection: " + (reason instanceof Error ? reason.message : describe(reason)), reason instanceof Error ? reason.stack : undefined);
  });
  send({ type: ${JSON.stringify(SITE_READY_MESSAGE)} });
  const report = () =>
    send({ type: ${JSON.stringify(SITE_LOCATION_MESSAGE)}, path: route(), search: location.search, hash: location.hash, title: document.title });
  for (const method of ["pushState", "replaceState"]) {
    const original = history[method];
    history[method] = function (...args) {
      const result = original.apply(this, args);
      report();
      return result;
    };
  }
  // The page cannot leave its frame: links elsewhere and window.open go to the shell, which asks the viewer.
  const openElsewhere = (href) => {
    const url = new URL(href, location.href);
    if (url.origin === shellOrigin && url.pathname.startsWith(SANDBOX_BASE + "/")) return false;
    send({ type: ${JSON.stringify(SITE_OPEN_LINK_MESSAGE)}, url: url.origin === shellOrigin && url.pathname.startsWith(SANDBOX_BASE) ? SITE_BASE : url.href });
    return true;
  };
  addEventListener(
    "click",
    (event) => {
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!link || event.defaultPrevented || link.hasAttribute("download")) return;
      if (openElsewhere(link.href)) {
        event.preventDefault();
      } else if (link.target && link.target !== "_self") {
        // No new windows from the sandbox: open the site's own pages in place.
        event.preventDefault();
        location.assign(link.href);
      }
    },
    true,
  );
  window.open = (href) => {
    if (href !== undefined && href !== "") openElsewhere(String(href));
    return null;
  };
  addEventListener("popstate", report);
  addEventListener("hashchange", report);
  addEventListener("pagehide", () => send({ type: ${JSON.stringify(SITE_UNLOAD_MESSAGE)} }));
  addEventListener("DOMContentLoaded", () => {
    report();
    const title = document.querySelector("title");
    if (title) new MutationObserver(report).observe(title, { childList: true, characterData: true, subtree: true });
  });
})();</script>${pageBridgeTag}`;
  const injected = `${themeMarkup}${script}`;
  const scan = blankNonMarkup(html);
  const head = /<head(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan);
  if (head) return insertAt(html, head.index + head[0].length, injected);
  const root = /<html(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan);
  if (root) return insertAt(html, root.index + root[0].length, `<head>${injected}</head>`);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  return doctype ? insertAt(html, doctype[0].length, `<head>${injected}</head>`) : `<head>${injected}</head>${html}`;
}

function blankNonMarkup(html: string): string {
  return html.replace(
    /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)/gi,
    (match) => " ".repeat(match.length),
  );
}

function insertAt(text: string, index: number, insert: string): string {
  return text.slice(0, index) + insert + text.slice(index);
}

function expiredSandboxHtml(): string {
  return `<!doctype html><meta charset="utf-8"><title>Expired</title>
<p>This page link has expired. Reload the page.</p>
<script>
if (window.top !== window) {
  const sandboxBase = (/^\\/sandbox\\/[^/]+/.exec(location.pathname) || [""])[0];
  parent.postMessage({ type: ${JSON.stringify(SANDBOX_EXPIRED_MESSAGE)}, sandboxBase }, new URL(location.href).origin);
}
</script>`;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** JSON safe to embed in a `<script type="application/json">` element. */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}
