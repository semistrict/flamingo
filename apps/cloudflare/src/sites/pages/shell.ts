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
import { consoleOriginFor, formatSiteUrl, resolvePrimaryOrigin, resolveSessionCookieDomain } from "../../lib/site-url.ts";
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
import { isLikelyHtmlSiteRoute, resolveServedPage } from "./served-page.ts";
import { shellConfigFor } from "./shell-config.ts";
import { escapeHtml, isHtml } from "./shared.ts";
import { resolvePageTitle } from "./stored-text.ts";
import { loadTheme } from "./theme.ts";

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
      loadTheme(env, site.orgId, { origin: url.origin, ctx }, timing),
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
  const pagePromise = timing.measure("page", () => resolveServedPage(env, auth, site, site.route));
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

  const headers = new Headers({ "Cache-Control": "no-store", "Referrer-Policy": "same-origin" });
  for (const cookie of setCookie) headers.append("Set-Cookie", cookie);
  const mintSandboxBase = async (themeVersion: number) =>
    `/sandbox/${await mintSandboxToken(env, {
      orgId: site.orgId,
      databaseId: site.databaseId,
      version: page.version ?? null,
      siteName: page.databaseName,
      themeVersion,
      hideChrome: Boolean(previewHideChrome || page.hideChrome || page.comments === false),
      siteBase: site.siteBase,
    })}`;

  // A site's files (scripts, images) opened directly are served from the sandbox, which needs no theme for them.
  if (!isHtml(page.contentType)) {
    if (eagerMetadata && ctx) ctx.waitUntil(eagerMetadata);
    headers.set("Location", `${await mintSandboxBase(0)}/${site.route}${url.search}`);
    return new Response(null, { status: 302, headers });
  }

  const themeMode: SiteThemeMode = page.themeMode ?? "inherit";
  const [[themeState, viewerName, memberDbState], pageTitle] = await Promise.all([
    (async () => {
      if (eagerMetadata) {
        const settled = await eagerMetadata;
        if (!settled.ok) throw settled.error;
        return settled.value;
      }
      return fetchShellMetadata();
    })(),
    timing.measure("title", () => resolvePageTitle(env, page, { url: request.url, ctx })),
  ]);
  const sandboxBase = await mintSandboxBase(themeState.version);
  const sandboxUrl = `${sandboxBase}/${site.route}${url.search}`;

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
      env,
    }),
    ...(page.comments === false ? { comments: false } : {}),
    ...(page.presence === false ? { presence: false } : {}),
    ...(canStar ? { starred: Boolean(memberDbState?.starred) } : {}),
    ...(session && isSignInConfigured(env) ? { refreshSession: true } : {}),
    ...(resolvedTheme ? { appearance: resolvedTheme.appearance } : {}),
  };
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Content-Security-Policy", shellCsp(url, consoleOriginFor(env, url)));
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
          pageTitle,
          // The emulator's user switcher is a tool for people: a screenshot shows the page without it.
          previewHideChrome === undefined ? env.EMULATOR?.shellBarScriptUrl : undefined,
        ),
    { headers },
  );
}
