import { FlamingoError, renderSiteThemeHeadMarkup, type OrgThemeRecord } from "@flamingo/protocol";
import { assetStore } from "../../asset-store.ts";
import type { Env } from "../../env.ts";
import { jsonError } from "../../http.ts";
import type { ServerTiming } from "../../lib/server-timing.ts";
import { serveStoredObject } from "../../object-response.ts";
import { contentVersion, UI_CSS_URL } from "../bundles.ts";
import { reactRuntime } from "../react-runtime.ts";
import { readSandboxToken, type SandboxPageGrant } from "../sandbox-token.ts";
import { SANDBOX_RESOURCE_HEADERS, sandboxCsp } from "../security.ts";
import { renderAppDocument } from "./app-document.ts";
import { expiredSandboxHtml, injectSandboxBootstrap } from "./html.ts";
import { loadFromSiteRoot } from "./nested-route.ts";
import { findSandboxPage, type SandboxAnswer, type SandboxPage } from "./sandbox-page.ts";
import { isHtml } from "./shared.ts";
import { readStoredText } from "./stored-text.ts";
import { loadThemeVersion } from "./theme.ts";

/** Change it with what is added to HTML pages, for browsers to fetch those they have again. */
const PAGE_FORMAT = "sandbox11";

/** A request for a site's file, and what its URL says of the page it is for. */
interface SandboxRequest {
  request: Request;
  env: Env;
  grant: SandboxPageGrant;
  /** `/sandbox/<token>` */
  base: string;
  siteBase: string;
  route: string;
  /** What every answer has. */
  headers: Headers;
  timing: ServerTiming;
  ctx?: ExecutionContext;
}

/**
 * A site's own files, for the page the shell frames. No Durable Object has a part in it: the URL
 * names the version of the site, the version's manifest names the files, and those come from
 * Cloudflare's cache or object storage.
 */
export async function serveSandbox(
  request: Request,
  env: Env,
  token: string,
  route: string,
  search: string,
  timing: ServerTiming,
  ctx?: ExecutionContext,
): Promise<Response> {
  const grant = await timing.measure("token", () => readSandboxToken(env, token));
  if (!grant) return expiredSandbox();

  const headers = new Headers({ ...SANDBOX_RESOURCE_HEADERS, "Content-Security-Policy": sandboxCsp(grant.embed) });
  const siteBase =
    grant.siteBase ?? `/sites/${encodeURIComponent(grant.orgId)}/${encodeURIComponent(grant.databaseId)}`;
  const context: SandboxRequest = { request, env, grant, base: `/sandbox/${token}`, siteBase, route, headers, timing, ctx };

  if (env.EMULATOR?.serveUpstreamSandbox) return serveUpstream(context, token, search);

  let answer: SandboxAnswer | "gone" | null;
  try {
    answer = await timing.measure("page", () => findSandboxPage(env, grant, route));
  } catch (err) {
    return failed(headers, err);
  }
  if (answer === "gone") return expiredSandbox();
  if (!answer) {
    headers.set("Content-Type", "text/plain; charset=utf-8");
    headers.set("Cache-Control", "no-store");
    return new Response("Page not found", { status: 404, headers });
  }
  if (answer.kind === "redirect") {
    headers.set("Location", `/sandbox/${encodeURIComponent(token)}${answer.to}${search}`);
    headers.set("Cache-Control", "no-store");
    return new Response(null, { status: 308, headers });
  }
  // By its content type, since even a .js URL can match an HTML SPA fallback.
  return isHtml(answer.contentType) ? serveDocument(context, answer) : serveFile(context, answer);
}

/** The document holds nothing but a request to load the site again. */
function expiredSandbox(): Response {
  return new Response(expiredSandboxHtml(), {
    status: 403,
    headers: {
      ...SANDBOX_RESOURCE_HEADERS,
      // Whether it was an embed's can no longer be told.
      "Content-Security-Policy": sandboxCsp(true),
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function serveUpstream(context: SandboxRequest, token: string, search: string): Promise<Response> {
  const { request, env, grant, base, siteBase, route } = context;
  const theme = await pageTheme(context);
  const injectPageBridge = !grant.hideChrome;
  return env.EMULATOR!.serveUpstreamSandbox!({
    request,
    sandbox: grant,
    token,
    route,
    search,
    themeRecord: theme.record,
    themeMode: "inherit",
    injectPageBridge,
    injectHtml: (html, themeMarkup) =>
      injectSandboxBootstrap(html, { siteBase, sandboxBase: base, pageBridge: injectPageBridge }, themeMarkup),
  });
}

async function serveFile({ request, env, route, headers, timing, ctx }: SandboxRequest, page: SandboxPage): Promise<Response> {
  headers.set("ETag", page.etag);
  headers.set("Cache-Control", page.cacheControl);
  if (request.headers.get("If-None-Match") === page.etag) return new Response(null, { status: 304, headers });
  headers.set("Content-Type", page.contentType);
  const { content } = page;
  if ("body" in content) return new Response(request.method === "HEAD" ? null : content.body, { headers });
  if (!("object" in content)) throw new TypeError(`'${page.file}' is an app's page, not a file.`);
  try {
    const served = await timing.measure("asset", () =>
      serveStoredObject(assetStore(env), content.object, request, headers, { ctx, etagOverride: page.etag }),
    );
    return served ?? missingFile(headers, route);
  } catch (err) {
    return failed(headers, err);
  }
}

async function serveDocument(context: SandboxRequest, page: SandboxPage): Promise<Response> {
  const { request, grant, base, siteBase, route, headers } = context;
  const pageBridge = !page.hideChrome && page.comments && !grant.hideChrome;
  // An app's page has no file: it is written here, and changes with whatever goes into it.
  const appHtml = "app" in page.content ? writeAppDocument(context, page.content.app) : null;
  const contentEtag = appHtml === null ? page.etag : `"app-${contentVersion(appHtml)}"`;
  try {
    const theme = page.themeMode === "inherit" ? await pageTheme(context) : { record: null, version: 0 };
    const themeTag = { none: "n", flamingo: "f", inherit: `t${theme.version}` }[page.themeMode];
    const etag = contentEtag.replace(/"$/, `-${PAGE_FORMAT}-${themeTag}${pageBridge ? "-pb1" : ""}"`);
    headers.set("ETag", etag);
    headers.set("Cache-Control", page.cacheControl);
    if (request.headers.get("If-None-Match") === etag) return new Response(null, { status: 304, headers });

    const html = appHtml ?? (await readDocument(context, page));
    if (html === null) return missingFile(headers, route);
    headers.set("Content-Type", page.contentType);
    if (request.method === "HEAD") return new Response(null, { headers });
    const isNested = page.file === "/index.html" && route.includes("/");
    return new Response(
      injectSandboxBootstrap(
        isNested ? loadFromSiteRoot(html, base) : html,
        { siteBase, sandboxBase: base, pageBridge },
        renderSiteThemeHeadMarkup(theme.record, page.themeMode),
      ),
      { headers },
    );
  } catch (err) {
    return failed(headers, err);
  }
}

function writeAppDocument({ env, grant, base }: SandboxRequest, descriptor: Parameters<typeof renderAppDocument>[0]["descriptor"]): string {
  return renderAppDocument({
    descriptor,
    runtime: reactRuntime(env.EMULATOR ? "development" : "production", descriptor.packages),
    base,
    title: grant.siteName,
    uiCss: UI_CSS_URL,
  });
}

async function readDocument({ request, env, timing, ctx }: SandboxRequest, { content, contentType }: SandboxPage): Promise<string | null> {
  if ("body" in content) return typeof content.body === "string" ? content.body : new TextDecoder().decode(content.body);
  if (!("object" in content)) return null;
  return timing.measure("asset", () => readStoredText(env, content.object, contentType, { url: request.url, ctx }));
}

/** The organization's theme. Inside another app, that app decides between light and dark, whatever the theme says. */
async function pageTheme({ request, env, grant, timing, ctx }: SandboxRequest): Promise<{ record: OrgThemeRecord | null; version: number }> {
  const origin = new URL(request.url).origin;
  const { record, version } = await loadThemeVersion(env, grant.orgId, grant.themeVersion, { origin, ctx }, timing);
  if (!grant.embed || !record) return { record, version };
  return { record: { ...record, theme: { ...record.theme, appearance: "system" } }, version };
}

function missingFile(headers: Headers, route: string): Response {
  return failed(
    headers,
    new FlamingoError("NOT_FOUND", `The file of the page at '/${route}' is missing from storage.`, {
      details: { route: `/${route}` },
      hint: "Redeploy the site (`npx @semistrict/flamingo deploy` or `git push`).",
    }),
  );
}

function failed(headers: Headers, err: unknown): Response {
  headers.delete("ETag");
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Type", "application/json");
  return jsonError(err, headers);
}
