import { FlamingoError, renderSiteThemeHeadMarkup, type OrgThemeRecord, type SiteThemeMode } from "@flamingo/protocol";
import { assetStore } from "../../asset-store.ts";
import type { ResolvedSitePage } from "../../dos/database-do.ts";
import type { Env } from "../../env.ts";
import { jsonError } from "../../http.ts";
import type { ServerTiming } from "../../lib/server-timing.ts";
import { readSandboxToken } from "../sandbox-token.ts";
import { SANDBOX_RESOURCE_HEADERS, sandboxCsp } from "../security.ts";
import { currentSiteAuth } from "../viewer.ts";
import { expiredSandboxHtml, injectSandboxBootstrap } from "./html.ts";
import { databaseStub, isHtml, loadTheme } from "./shared.ts";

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

  if (env.EMULATOR?.serveUpstreamSandbox) {
    try {
      await timing.measure("auth", () => currentSiteAuth(env, sandbox.auth, sandbox.databaseId));
    } catch (err) {
      headers.set("Cache-Control", "no-store");
      return jsonError(err, headers);
    }
    const themeState = await loadTheme(env, sandbox.orgId, timing);
    const sandboxBase = `/sandbox/${token}`;
    const siteBase =
      sandbox.siteBase ?? `/sites/${encodeURIComponent(sandbox.orgId)}/${encodeURIComponent(sandbox.databaseId)}`;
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
    if (env.EMULATOR?.resolveLocalSitePage) {
      page = await env.EMULATOR.resolveLocalSitePage({
        orgId: sandbox.orgId,
        siteId: sandbox.databaseId,
        route,
        viewerIsOwner: Boolean(auth.siteRoles?.includes("owner") || auth.member?.roles.includes("admin")),
      });
    }
    if (!page) {
      page = await timing.measure("page", () =>
        databaseStub(env, sandbox.orgId, sandbox.databaseId).resolveSitePage(auth, route),
      );
    }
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
  const themeMode: SiteThemeMode = page.themeMode ?? "inherit";
  // Use the resolved content type, since even a .js URL can match an HTML SPA fallback.
  // Start R2 alongside HTML metadata unless a conditional request could avoid the read.
  const object = page.object;
  const ranged = !inject && request.method === "GET" && request.headers.has("Range");
  const readAsset = (useRange = ranged) =>
    timing.measure("asset", () => assetStore(env).get(object!, useRange ? { range: request.headers } : {}));
  const conditional = request.headers.get("If-None-Match");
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
    ? page.etag.replace(/"$/, `-sandbox9-${themeTag}${injectPageBridge ? "-pb1" : ""}"`)
    : page.etag;
  headers.set("ETag", etag);
  headers.set("Cache-Control", page.cacheControl);
  if (conditional === etag) {
    return new Response(null, { status: 304, headers });
  }
  headers.set("Content-Type", page.contentType);

  let body: ReadableStream | Uint8Array<ArrayBuffer> | string;
  if (object) {
    let obj = conditional ? await readAsset() : asset;
    if (!obj) {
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
    if (!inject) {
      headers.set("Accept-Ranges", "bytes");
      const ifRange = request.headers.get("If-Range")?.trim() ?? null;
      if (ranged && ifRange && ifRange !== etag) {
        void obj.body?.cancel();
        obj = await readAsset(false);
        if (!obj) {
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
      }
      if (!obj.body) {
        headers.set("Content-Range", `bytes */${obj.sizeBytes}`);
        return new Response(null, { status: 416, headers });
      }
      if (request.method === "HEAD") {
        void obj.body.cancel();
        headers.set("Content-Length", String(obj.sizeBytes));
        return new Response(null, { status: 200, headers });
      }
      if (obj.range) {
        const { offset, length } = obj.range;
        headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${obj.sizeBytes}`);
        headers.set("Content-Length", String(length));
        return new Response(obj.body, { status: 206, headers });
      }
      headers.set("Content-Length", String(obj.sizeBytes));
      return new Response(obj.body, { status: 200, headers });
    }
    if (!obj.body) {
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
    const sandboxBase = `/sandbox/${token}`;
    const siteBase =
      sandbox.siteBase ?? `/sites/${encodeURIComponent(sandbox.orgId)}/${encodeURIComponent(sandbox.databaseId)}`;
    const themeMarkup = renderSiteThemeHeadMarkup(
      sandbox.embed ? followingApp(themeState.record) : themeState.record,
      themeMode,
    );
    body = injectSandboxBootstrap(body, { siteBase, sandboxBase, pageBridge: injectPageBridge }, themeMarkup);
  }
  return new Response(body, { headers });
}
