import { FlamingoError, renderSiteThemeHeadMarkup, type OrgThemeRecord, type SiteThemeMode } from "@flamingo/protocol";
import { assetStore } from "../../asset-store.ts";
import type { ResolvedSitePage } from "../../dos/database-do.ts";
import type { Env } from "../../env.ts";
import { jsonError } from "../../http.ts";
import type { ServerTiming } from "../../lib/server-timing.ts";
import { serveStoredObject } from "../../object-response.ts";
import { contentVersion, UI_CSS_URL } from "../bundles.ts";
import { reactRuntime } from "../react-runtime.ts";
import { readSandboxToken } from "../sandbox-token.ts";
import { SANDBOX_RESOURCE_HEADERS, sandboxCsp } from "../security.ts";
import { currentSiteAuth } from "../viewer.ts";
import { renderAppDocument } from "./app-document.ts";
import { expiredSandboxHtml, injectSandboxBootstrap } from "./html.ts";
import { loadFromSiteRoot } from "./nested-route.ts";
import { resolveServedPage } from "./served-page.ts";
import { isHtml, loadTheme } from "./shared.ts";

/** An app's page has no file: its HTML is written here, and changes with whatever goes into it. */
function withAppDocument(page: ResolvedSitePage, env: Env, sandboxBase: string): ResolvedSitePage {
  if (!page.app) return page;
  const body = renderAppDocument({
    descriptor: page.app,
    runtime: reactRuntime(env.EMULATOR ? "development" : "production", page.app.packages),
    base: sandboxBase,
    title: page.databaseName,
    uiCss: UI_CSS_URL,
  });
  return { ...page, body, etag: `"app-${contentVersion(body)}"` };
}

/** Inside another app, that app decides between light and dark, whatever the organization's theme says. */
function followingApp(record: OrgThemeRecord | null): OrgThemeRecord | null {
  return record && { ...record, theme: { ...record.theme, appearance: "system" } };
}

export async function serveSandbox(
  request: Request,
  env: Env,
  token: string,
  route: string,
  search: string,
  timing: ServerTiming,
  ctx?: ExecutionContext,
): Promise<Response> {
  const sandbox = await timing.measure("token", () => readSandboxToken(env, token));
  const headers = new Headers({ ...SANDBOX_RESOURCE_HEADERS, "Content-Security-Policy": sandboxCsp(sandbox?.embed) });
  if (!sandbox) {
    // Whether it was an embed's can no longer be told; the document holds nothing but a request to reload.
    headers.set("Content-Security-Policy", sandboxCsp(true));
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Cache-Control", "no-store");
    return new Response(expiredSandboxHtml(), { status: 403, headers });
  }

  const sandboxBase = `/sandbox/${token}`;
  const siteBase =
    sandbox.siteBase ?? `/sites/${encodeURIComponent(sandbox.orgId)}/${encodeURIComponent(sandbox.databaseId)}`;

  if (env.EMULATOR?.serveUpstreamSandbox) {
    try {
      await timing.measure("auth", () => currentSiteAuth(env, sandbox.auth, sandbox.databaseId));
    } catch (err) {
      headers.set("Cache-Control", "no-store");
      return jsonError(err, headers);
    }
    const themeState = await loadTheme(env, sandbox.orgId, timing);
    const injectPageBridge = !sandbox.hideChrome;
    const themeRecord = sandbox.embed ? followingApp(themeState.record) : themeState.record;
    return env.EMULATOR.serveUpstreamSandbox({
      request,
      sandbox,
      token,
      route,
      search,
      themeRecord,
      themeMode: "inherit",
      injectPageBridge,
      injectHtml: (html, themeMarkup) =>
        injectSandboxBootstrap(html, { siteBase, sandboxBase, pageBridge: injectPageBridge }, themeMarkup),
    });
  }

  let page: ResolvedSitePage | null = null;
  try {
    const auth = await timing.measure("auth", () => currentSiteAuth(env, sandbox.auth, sandbox.databaseId));
    page = await timing.measure("page", () => resolveServedPage(env, auth, sandbox, route));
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

  page = withAppDocument(page, env, sandboxBase);

  const inject = isHtml(page.contentType);
  const themeMode: SiteThemeMode = page.themeMode ?? "inherit";
  const object = page.object;
  const conditional = request.headers.get("If-None-Match");

  // Non-HTML R2-backed Git site blobs (> 64 KiB) are immutable and served through the shared
  // edge-cached object path (`caches.default`, Range/206/416, If-Range, conditional headers).
  if (!inject && object) {
    headers.set("ETag", page.etag);
    headers.set("Cache-Control", page.cacheControl);
    if (conditional === page.etag) {
      return new Response(null, { status: 304, headers });
    }
    headers.set("Content-Type", page.contentType);
    let served: Response | null;
    try {
      served = await timing.measure("asset", () =>
        serveStoredObject(assetStore(env), object, request, headers, { ctx, etagOverride: page.etag }),
      );
    } catch (err) {
      headers.set("Cache-Control", "no-store");
      return jsonError(err, headers);
    }
    if (!served) {
      headers.delete("ETag");
      headers.set("Cache-Control", "no-store");
      headers.set("Content-Type", "application/json");
      return jsonError(
        new FlamingoError("NOT_FOUND", `The file of the page at '/${route}' is missing from storage.`, {
          details: { route: `/${route}` },
          hint: "Redeploy the site (`npx @semistrict/flamingo deploy` or `git push`).",
        }),
        headers,
      );
    }
    return served;
  }

  // Use the resolved content type, since even a .js URL can match an HTML SPA fallback.
  // Start R2 alongside HTML metadata unless a conditional request could avoid the read.
  const readAsset = () => timing.measure("asset", () => assetStore(env).get(object!));
  const metadata = await Promise.all([
    inject && themeMode === "inherit" ? loadTheme(env, sandbox.orgId, timing) : { record: null, version: 0 },
    object && !conditional ? readAsset() : undefined,
  ]).catch((err) => {
    headers.set("Cache-Control", "no-store");
    return jsonError(err, headers);
  });
  if (metadata instanceof Response) return metadata;
  const [themeState, asset] = metadata;
  const themeTag = themeMode === "none" ? "n" : themeMode === "flamingo" ? "f" : `t${themeState.version}`;
  const injectPageBridge = inject && !page.hideChrome && page.comments !== false && !sandbox.hideChrome;
  const etag = inject
    ? page.etag.replace(/"$/, `-sandbox10-${themeTag}${injectPageBridge ? "-pb1" : ""}"`)
    : page.etag;
  headers.set("ETag", etag);
  headers.set("Cache-Control", page.cacheControl);
  if (conditional === etag) {
    return new Response(null, { status: 304, headers });
  }
  headers.set("Content-Type", page.contentType);

  let body: ReadableStream | Uint8Array<ArrayBuffer> | string;
  if (object) {
    const obj = conditional ? await readAsset() : asset;
    if (!obj || !obj.body) {
      headers.delete("ETag");
      headers.set("Cache-Control", "no-store");
      headers.set("Content-Type", "application/json");
      return jsonError(
        new FlamingoError("NOT_FOUND", `The file of the page at '/${route}' is missing from storage.`, {
          details: { route: `/${route}` },
          hint: "Redeploy the site (`npx @semistrict/flamingo deploy` or `git push`).",
        }),
        headers,
      );
    }
    body = await new Response(obj.body).text();
  } else if (page.bodyBytes) {
    body = page.bodyBytes;
  } else {
    body = page.body ?? "";
  }
  if (request.method === "HEAD") return new Response(null, { headers });
  if (inject && typeof body === "string") {
    if (page.pageId === "/index.html" && route.includes("/")) body = loadFromSiteRoot(body, sandboxBase);
    const themeMarkup = renderSiteThemeHeadMarkup(
      sandbox.embed ? followingApp(themeState.record) : themeState.record,
      themeMode,
    );
    body = injectSandboxBootstrap(body, { siteBase, sandboxBase, pageBridge: injectPageBridge }, themeMarkup);
  }
  return new Response(body, { headers });
}
