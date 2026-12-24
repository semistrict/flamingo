import {
  doNames,
  renderShellThemeHeadMarkup,
  resolveOrgTheme,
  resolveShellBackgroundCss,
  toFlamingoError,
  type SiteThemeMode,
} from "@flamingo/protocol";
import type { ResolvedSitePage } from "../../dos/database-do.ts";
import type { BrowserSession } from "../../bouncer.ts";
import type { Env } from "../../env.ts";
import { htmlPage } from "../../html-page.ts";
import { jsonError } from "../../http.ts";
import type { ServerTiming } from "../../lib/server-timing.ts";
import { formatSiteUrl, resolvePrimaryOrigin, resolveSessionCookieDomain } from "../../lib/site-url.ts";
import { isSignInConfigured, SignInSessionError } from "../../sign-in/index.ts";
import type { ResolvedSiteTarget } from "../routing.ts";
import { mintSandboxToken } from "../sandbox-token.ts";
import { shellCsp } from "../security.ts";
import type { ShellConfig } from "../shell-config.ts";
import {
  resolveSiteViewer,
  resolveViewerName,
  SiteViewerAuthError,
} from "../viewer.ts";
import { renderShell } from "./html.ts";
import { shellConfigFor } from "./shell-config.ts";
import { databaseStub, escapeHtml, isHtml, loadTheme } from "./shared.ts";

/**
 * Predict whether a hosted site route is likely to resolve to an HTML page (so shell metadata
 * can overlap with `DatabaseDO.resolveSitePage`) vs a non-HTML asset extension (`.js`, `.css`,
 * images, fonts, JSON, etc., where org theme must never be fetched eagerly).
 */
export function isLikelyHtmlSiteRoute(route: string): boolean {
  const clean = (route.split(/[?#]/, 1)[0] ?? "").trim();
  if (!clean || clean === "/" || clean.endsWith("/")) return true;
  const lastSegment = clean.slice(clean.lastIndexOf("/") + 1);
  const dotIndex = lastSegment.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === lastSegment.length - 1) return true;
  const ext = lastSegment.slice(dotIndex + 1).toLowerCase();
  return ext === "html" || ext === "htm";
}

export async function serveShell(
  request: Request,
  env: Env,
  url: URL,
  site: ResolvedSiteTarget,
  timing: ServerTiming,
  ctx?: ExecutionContext,
  options?: { preloadedSession?: Promise<BrowserSession> },
): Promise<Response> {
  const primaryOrigin = resolvePrimaryOrigin(env, url);
  let viewer: Awaited<ReturnType<typeof resolveSiteViewer>>;
  try {
    viewer = await timing.measure("viewer", () =>
      resolveSiteViewer(env, request, site, {
        refresh: "if-expired",
        skipDatabaseRoles: true,
        ...(options?.preloadedSession ? { preloadedSession: options.preloadedSession } : {}),
      }),
    );
  } catch (err) {
    const setCookie =
      err instanceof SiteViewerAuthError || err instanceof SignInSessionError ? err.setCookie : [];
    const flg =
      err instanceof SiteViewerAuthError
        ? err.error
        : err instanceof SignInSessionError
          ? toFlamingoError(err.cause)
          : toFlamingoError(err);
    const acceptsHtml = (request.headers.get("Accept") ?? "").includes("text/html");
    if (flg.code === "UNAUTHENTICATED" && acceptsHtml && isSignInConfigured(env)) {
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
      const consoleHref =
        site.isSubdomain && url.origin !== primaryOrigin ? `${primaryOrigin}/console` : "/console";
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
  const fetchShellMetadata = () =>
    Promise.all([
      loadTheme(env, site.orgId, timing),
      timing.measure("name", () => resolveViewerName(env, auth, session?.name ?? null)),
      canStar
        ? timing
            .measure("workspace", () =>
              env.MEMBER_DO.getByName(doNames.member(site.orgId, auth.uid!)).getDatabaseWorkspaceState(
                site.databaseId,
              ),
            )
            .catch(() => null)
        : Promise.resolve(null),
    ]);

  // Overlap read-only HTML shell metadata with resolveSitePage on likely HTML routes; never fetch
  // org theme eagerly on non-HTML file extensions (e.g. .js, .css, images, fonts, .json).
  const pagePromise = timing.measure("page", async () => {
    if (env.EMULATOR?.resolveLocalSitePage) {
      const local = await env.EMULATOR.resolveLocalSitePage({
        orgId: site.orgId,
        siteId: site.databaseId,
        route: site.route,
        viewerIsOwner: Boolean(auth.siteRoles?.includes("owner") || auth.member?.roles.includes("admin")),
      });
      if (local) return local;
    }
    return db.resolveSitePage(auth, site.route);
  });
  const eagerMetadata = isLikelyHtmlSiteRoute(site.route)
    ? fetchShellMetadata().then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      )
    : null;

  let page: ResolvedSitePage | null;
  try {
    page = await pagePromise;
  } catch (err) {
    if (eagerMetadata && ctx) ctx.waitUntil(eagerMetadata);
    if (setCookie.length > 0) {
      const errHeaders = new Headers({ "Cache-Control": "no-store" });
      for (const cookie of setCookie) errHeaders.append("Set-Cookie", cookie);
      return jsonError(err, errHeaders);
    }
    throw err;
  }
  if (!page && env.EMULATOR?.upstreamConfigured && isLikelyHtmlSiteRoute(site.route)) {
    const dbMeta = await env.ORG_DO.getByName(doNames.org(site.orgId))
      .getDatabaseMeta(site.databaseId)
      .catch(() => null);
    page = {
      pageId: "upstream-dev",
      route: site.route || "/",
      contentType: "text/html; charset=utf-8",
      body: "",
      cacheControl: "private, no-store",
      etag: '"upstream-dev"',
      hideChrome: false,
      comments: true,
      themeMode: "inherit",
      databaseName: dbMeta?.name ?? "Local App",
    };
  }
  if (!page) {
    if (eagerMetadata && ctx) ctx.waitUntil(eagerMetadata);
    const notFoundHeaders = new Headers({ "Content-Type": "text/plain; charset=utf-8" });
    if (setCookie.length > 0) {
      notFoundHeaders.set("Cache-Control", "no-store");
      for (const cookie of setCookie) notFoundHeaders.append("Set-Cookie", cookie);
    }
    return new Response("Page not found", { status: 404, headers: notFoundHeaders });
  }

  if (page.redirectTo) {
    if (eagerMetadata && ctx) ctx.waitUntil(eagerMetadata);
    const redirectHeaders = new Headers({
      Location: `${site.siteBase}${page.redirectTo}${url.search}`,
      "Cache-Control": "no-store",
    });
    for (const cookie of setCookie) redirectHeaders.append("Set-Cookie", cookie);
    return new Response(null, { status: 308, headers: redirectHeaders });
  }

  const hideSandboxChrome = Boolean(previewHideChrome || page.hideChrome || page.comments === false);
  const sandboxBase = `/sandbox/${await mintSandboxToken(env, auth, site.databaseId, {
    ...(hideSandboxChrome ? { hideChrome: true } : {}),
    siteBase: site.siteBase,
  })}`;
  const sandboxUrl = `${sandboxBase}/${site.route}${url.search}`;
  const headers = new Headers({ "Cache-Control": "no-store", "Referrer-Policy": "same-origin" });
  for (const cookie of setCookie) headers.append("Set-Cookie", cookie);

  // A site's files (scripts, images) opened directly are served from the sandbox.
  if (!isHtml(page.contentType)) {
    if (eagerMetadata && ctx) ctx.waitUntil(eagerMetadata);
    headers.set("Location", sandboxUrl);
    return new Response(null, { status: 302, headers });
  }

  const themeMode: SiteThemeMode = page.themeMode ?? "inherit";
  const [themeState, viewerName, memberDbState] = await (async () => {
    if (eagerMetadata) {
      const settled = await eagerMetadata;
      if (!settled.ok) throw settled.error;
      return settled.value;
    }
    return fetchShellMetadata();
  })();

  if (trackMemberOpen) {
    const recordOpen = env.MEMBER_DO.getByName(doNames.member(site.orgId, auth.uid!))
      .recordDatabaseOpen({ databaseId: site.databaseId, surface: "site" })
      .catch(() => null);
    if (ctx) {
      ctx.waitUntil(recordOpen);
    } else {
      void recordOpen;
    }
  }

  const resolvedTheme =
    themeMode === "none" ? null : resolveOrgTheme(themeMode === "flamingo" ? null : themeState.record);
  const config: ShellConfig = {
    ...shellConfigFor({
      origin: url.origin,
      site,
      page,
      auth,
      viewerName,
      sandboxBase,
      chrome: !page.hideChrome && !previewHideChrome,
    }),
    ...(page.comments === false ? { comments: false } : {}),
    ...(page.presence === false ? { presence: false } : {}),
    ...(canStar ? { starred: Boolean(memberDbState?.starred) } : {}),
    ...(session && isSignInConfigured(env) ? { refreshSession: true } : {}),
    ...(resolvedTheme ? { appearance: resolvedTheme.appearance } : {}),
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
    request.method === "HEAD"
      ? null
      : renderShell(
          config,
          sandboxUrl,
          shellBg,
          shellThemeMarkup,
          canonicalUrl,
          page.title,
          env.EMULATOR?.shellBarScriptUrl,
        ),
    { headers },
  );
}
