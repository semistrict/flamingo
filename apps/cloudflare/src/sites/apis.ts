import {
  API_CONNECTED_MESSAGE,
  doNames,
  FlamingoError,
  toFlamingoError,
  type AuthContext,
  type PageApiStatus,
} from "@flamingo/protocol";
import { sha256Hex, toBase64Url } from "@flamingo/core";
import { requestTokens } from "../oauth-tokens.ts";
import type { Env } from "../env.ts";

import { bearerTokenFrom, buildCookieHeader, clearCookieHeader, jsonError, parseCookies, readBoundedText } from "../http.ts";
import { sealJson, unsealJson } from "../sealed.ts";
import { escapeHtml } from "./pages.ts";
import { SITE_REQUEST_HEADER } from "./shell-config.ts";
import { resolveSiteViewer } from "./viewer.ts";

/**
 * HTTP API for outside APIs installed in `flamingo:apis`:
 * - `GET  /v1/orgs/:t/dbs/:d/apis`: APIs the caller may invoke, with OAuth connection status.
 * - `ANY  /v1/orgs/:t/dbs/:d/apis/proxy/<host>/<path>`: forward a request, adding the credential.
 * - `GET  /v1/orgs/:t/dbs/:d/apis/:apiId/connect`: start the OAuth sign-in (a popup navigation).
 * - `DELETE /v1/orgs/:t/dbs/:d/apis/:apiId/connection`: forget the caller's connection.
 * - `GET  /oauth/apis/callback`: the OAuth redirect URI (fixed, to register with providers).
 *
 * Callers authenticate with a bearer token, or (hosted sites' shells) the session cookie plus the
 * `X-Flamingo-Site` header, which cross-site requests cannot send.
 */

const APIS_RE = /^\/v1\/orgs\/([^/]+)\/dbs\/([^/]+)\/apis(?:\/(.*))?$/;
const HOST_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
export const API_OAUTH_CALLBACK_PATH = "/oauth/apis/callback";
const OAUTH_STATE_COOKIE = "flg_api_oauth";
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/** Request headers never forwarded to an outside API (credentials, routing and method overrides). */
const DROPPED_REQUEST_HEADERS = new Set([
  "authorization",
  "cookie",
  "host",
  "origin",
  "referer",
  "connection",
  "content-length",
  "transfer-encoding",
  "forwarded",
  "via",
  "x-real-ip",
  "true-client-ip",
  // Method and URL overrides would bypass the API's `methods` and `paths` allowlists.
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
  "x-original-method",
  "x-original-url",
  "x-rewrite-url",
  SITE_REQUEST_HEADER.toLowerCase(),
]);
const DROPPED_REQUEST_HEADER_PREFIXES = ["cf-", "x-forwarded-", "x-flamingo-", "sec-"];

/**
 * Response headers passed back from an outside API. Responses are served from Flamingo's origin,
 * so headers that act on the origin (cookies, Clear-Site-Data, HSTS, reporting) never pass.
 */
const FORWARDED_RESPONSE_HEADERS = new Set([
  "content-type",
  "content-language",
  "content-disposition",
  "etag",
  "last-modified",
  "location",
  "retry-after",
  "link",
  "date",
  "expires",
  "vary",
]);
const BLOCKED_X_RESPONSE_HEADERS = new Set(["x-frame-options", "x-xss-protection", "x-content-type-options", "x-dns-prefetch-control"]);

function forwardedResponseHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return FORWARDED_RESPONSE_HEADERS.has(lower) || (lower.startsWith("x-") && !BLOCKED_X_RESPONSE_HEADERS.has(lower));
}

interface OAuthState {
  orgId: string;
  databaseId: string;
  apiId: string;
  principal: string;
  /** SHA-256 of the API's credential binding when the sign-in started (see `apiBinding`). */
  binding: string;
  verifier: string;
  state: string;
  exp: number;
}

export async function handleApiRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname === API_OAUTH_CALLBACK_PATH && request.method === "GET") {
    return finishConnect(request, env, url);
  }
  const match = APIS_RE.exec(url.pathname);
  if (!match) return null;
  const scope = { orgId: decodeURIComponent(match[1]!), databaseId: decodeURIComponent(match[2]!) };
  const rest = match[3] ?? "";
  try {
    if (rest.startsWith("proxy/")) {
      return await proxy(request, env, url, scope, rest.slice("proxy/".length));
    }
    const [apiId, action, ...extra] = rest.split("/").map(decodeURIComponent);
    if (!apiId && request.method === "GET") return await listApis(request, env, url, scope);
    if (apiId && action === "connect" && extra.length === 0 && request.method === "GET") {
      return await startConnect(request, env, url, scope, apiId);
    }
    if (apiId && action === "connection" && extra.length === 0 && request.method === "DELETE") {
      const auth = await apiCaller(request, env, scope, "data:write");
      return Response.json(await databaseStub(env, scope).disconnectApi(auth, apiId));
    }
    throw new FlamingoError("NOT_FOUND", `Route '${request.method} ${url.pathname}' not found.`);
  } catch (err) {
    return jsonError(err, { "X-Flamingo-Error": "1", "Cache-Control": "no-store" });
  }
}

function databaseStub(env: Env, scope: { orgId: string; databaseId: string }) {
  return env.DATABASE_DO.getByName(doNames.database(scope.orgId, scope.databaseId));
}

/** The caller of a fetch-style API request (not a navigation), holding `requiredScope`. */
async function apiCaller(
  request: Request,
  env: Env,
  scope: { orgId: string; databaseId: string },
  requiredScope: "data:read" | "data:write",
): Promise<AuthContext> {
  if (!bearerTokenFrom(request) && !request.headers.has(SITE_REQUEST_HEADER)) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Browser calls to this API must come from a hosted site (send the ${SITE_REQUEST_HEADER} header), or use a bearer token.`,
    );
  }
  const { auth } = await resolveSiteViewer(env, request, scope);
  if (!hasScope(auth, requiredScope)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `This token lacks the '${requiredScope}' scope.`, {
      details: { requiredScope },
    });
  }
  return auth;
}

/** Connecting an account stores credentials others may use: it needs `data:write`. */
function assertConnectScope(auth: AuthContext): void {
  if (!hasScope(auth, "data:write")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'data:write' scope.", {
      details: { requiredScope: "data:write" },
    });
  }
}

/**
 * Whether a caller's credential carries a scope. Session viewers hold `*`; a restricted token
 * stays restricted whatever its principal's roles.
 */
export function hasScope(auth: AuthContext, scope: string): boolean {
  return auth.scopes.includes("*") || auth.scopes.includes(scope);
}

async function listApis(
  request: Request,
  env: Env,
  url: URL,
  scope: { orgId: string; databaseId: string },
): Promise<Response> {
  const auth = await apiCaller(request, env, scope, "data:read");
  const statuses = await databaseStub(env, scope).listPageApis(auth);
  const base = `${url.origin}/v1/orgs/${encodeURIComponent(scope.orgId)}/dbs/${encodeURIComponent(scope.databaseId)}/apis`;
  const apis: PageApiStatus[] = statuses.map((s) => ({
    ...s,
    connectUrl: s.auth === "oauth2" ? `${base}/${encodeURIComponent(s.id)}/connect` : null,
  }));
  return Response.json({ apis }, { headers: { "Cache-Control": "no-store" } });
}

/* ----------------------------- Proxy ----------------------------- */

async function proxy(
  request: Request,
  env: Env,
  url: URL,
  scope: { orgId: string; databaseId: string },
  hostAndPath: string,
): Promise<Response> {
  const slash = hostAndPath.indexOf("/");
  const host = slash === -1 ? hostAndPath : hostAndPath.slice(0, slash);
  if (!HOST_RE.test(host)) {
    throw new FlamingoError("INVALID_QUERY", `'${host}' is not a hostname.`);
  }
  const target = new URL(`https://${host}${slash === -1 ? "/" : hostAndPath.slice(slash)}${url.search}`);
  const auth = await apiCaller(request, env, scope, "data:write");
  return callInstalledApi(env, auth, scope, new Request(target, request));
}

/**
 * Send `request` (an https:// URL of an installed API's host) as `auth`: authorize it against
 * the API's allowlists and `allow invoke` rules, add the credential (refreshing OAuth tokens),
 * and return the API's response. Shared by the HTTP proxy and MCP `apis_fetch`.
 */
/** How much of a failed upstream response's body the database log keeps. */
const FAILED_BODY_LOG_BYTES = 2_048;

/** The URL as logged: without the query parameters Flamingo added (they may hold credentials). */
function loggedUrl(target: URL, addedQuery: Record<string, string>): string {
  const url = new URL(target);
  for (const name of Object.keys(addedQuery)) url.searchParams.delete(name);
  return url.href;
}

/** Log a failed outside API call in its database; logging never fails the call itself. */
async function recordApiFailure(
  db: ReturnType<typeof databaseStub>,
  auth: AuthContext,
  failure: { apiId: string; method: string; url: string; status: number | null; message: string; body?: string },
): Promise<void> {
  await db.recordApiFailure(auth, failure).catch(() => undefined);
}

export async function callInstalledApi(
  env: Env,
  auth: AuthContext,
  scope: { orgId: string; databaseId: string },
  request: Request,
): Promise<Response> {
  const target = new URL(request.url);
  if (target.protocol !== "https:" || target.port || target.username || target.password) {
    throw new FlamingoError("INVALID_QUERY", `Outside APIs are called over https:// on the default port (got '${target.origin}').`);
  }
  const db = databaseStub(env, scope);
  const credentials = await db.planApiCall(auth, {
    host: target.hostname,
    path: target.pathname,
    method: request.method,
  });

  const headers = new Headers();
  for (const [name, value] of request.headers) {
    const lower = name.toLowerCase();
    if (DROPPED_REQUEST_HEADERS.has(lower) || DROPPED_REQUEST_HEADER_PREFIXES.some((p) => lower.startsWith(p))) continue;
    headers.set(name, value);
  }
  for (const [name, value] of Object.entries(credentials.headers)) headers.set(name, value);
  for (const [name, value] of Object.entries(credentials.query)) target.searchParams.set(name, value);

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer(),
      redirect: "manual",
    });
  } catch (err) {
    const message = `${target.hostname} could not be reached: ${String(err)}`;
    await recordApiFailure(db, auth, { apiId: credentials.apiId, method: request.method, url: loggedUrl(target, credentials.query), status: null, message });
    throw new FlamingoError("UPSTREAM_UNAVAILABLE", message);
  }
  if (upstream.status >= 400) {
    await recordApiFailure(db, auth, {
      apiId: credentials.apiId,
      method: request.method,
      url: loggedUrl(target, credentials.query),
      status: upstream.status,
      message: `${request.method} ${target.hostname}${target.pathname} returned ${upstream.status} ${upstream.statusText}`.trim(),
      body: (await readBoundedText(upstream.clone(), FAILED_BODY_LOG_BYTES)).text,
    });
  }
  const responseHeaders = new Headers({ "Cache-Control": "no-store" });
  for (const [name, value] of upstream.headers) {
    if (forwardedResponseHeader(name)) responseHeaders.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
}

/* ----------------------------- OAuth ----------------------------- */

async function startConnect(
  request: Request,
  env: Env,
  url: URL,
  scope: { orgId: string; databaseId: string },
  apiId: string,
): Promise<Response> {
  const { auth } = await resolveSiteViewer(env, request, scope);
  assertConnectScope(auth);
  const start = await databaseStub(env, scope).apiOAuthStart(auth, apiId);
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const state = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const challenge = toBase64Url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
  );

  const authorize = new URL(start.authorizeUrl);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("client_id", start.clientId);
  authorize.searchParams.set("redirect_uri", `${url.origin}${API_OAUTH_CALLBACK_PATH}`);
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("code_challenge", challenge);
  authorize.searchParams.set("code_challenge_method", "S256");
  if (start.scopes.length > 0) authorize.searchParams.set(start.scopeParam, start.scopes.join(start.scopeSeparator));
  for (const [name, value] of Object.entries(start.authorizeParams)) authorize.searchParams.set(name, value);

  const sealed = await sealJson(env, "api-oauth-state", {
    ...scope,
    apiId,
    principal: start.principal,
    binding: await sha256Hex(start.binding),
    verifier,
    state,
    exp: Date.now() + OAUTH_STATE_TTL_MS,
  } satisfies OAuthState);
  // A page, not a redirect: it cuts the popup's link to the site's shell before going to the
  // provider, so the provider's pages can never reach (or navigate) the shell's window.
  const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const target = JSON.stringify(authorize.toString()).replaceAll("<", "\\u003c");
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Signing in…</title><p>Signing in…</p>
<script nonce="${nonce}">window.opener = null; location.replace(${target});</script>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`,
        "Referrer-Policy": "no-referrer",
        "Set-Cookie": buildCookieHeader(OAUTH_STATE_COOKIE, sealed, {
          maxAge: OAUTH_STATE_TTL_MS / 1000,
          secure: url.protocol === "https:",
          path: API_OAUTH_CALLBACK_PATH,
        }),
      },
    },
  );
}

async function finishConnect(request: Request, env: Env, url: URL): Promise<Response> {
  const clearState = clearCookieHeader(OAUTH_STATE_COOKIE, url.protocol === "https:", API_OAUTH_CALLBACK_PATH);
  try {
    const raw = parseCookies(request)[OAUTH_STATE_COOKIE];
    const saved = raw ? await unsealJson<OAuthState>(env, "api-oauth-state", raw) : null;
    if (!saved || saved.state !== url.searchParams.get("state") || saved.exp <= Date.now()) {
      throw new FlamingoError("UNAUTHENTICATED", "This sign-in expired or was started in another browser. Start it again.");
    }
    const providerError = url.searchParams.get("error");
    if (providerError) {
      throw new FlamingoError(
        "UNAUTHENTICATED",
        `The provider did not connect the account: ${url.searchParams.get("error_description") ?? providerError}`,
      );
    }
    const code = url.searchParams.get("code");
    if (!code) throw new FlamingoError("INVALID_QUERY", "The provider returned no authorization code.");

    const scope = { orgId: saved.orgId, databaseId: saved.databaseId };
    const { auth } = await resolveSiteViewer(env, request, scope);
    assertConnectScope(auth);
    const db = databaseStub(env, scope);
    const client = await db.apiOAuthClient(auth, saved.apiId, saved.principal);
    if ((await sha256Hex(client.binding)) !== saved.binding) {
      throw new FlamingoError("UNAUTHENTICATED", "This API changed while you were signing in. Connect it again.");
    }
    const tokens = await requestTokens(client, {
      grant_type: "authorization_code",
      code,
      redirect_uri: `${url.origin}${API_OAUTH_CALLBACK_PATH}`,
      code_verifier: saved.verifier,
    });
    await db.storeApiConnection(auth, saved.apiId, saved.principal, tokens, client.binding);
    return callbackPage(200, "Connected", `Your account is connected. You can close this window.`, saved.apiId, clearState);
  } catch (err) {
    const flg = toFlamingoError(err);
    return callbackPage(flg.status, "Not connected", `${flg.message} ${flg.hint}`, null, clearState);
  }
}

function callbackPage(status: number, title: string, message: string, apiId: string | null, setCookie: string): Response {
  const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const notify = apiId
    ? `<script nonce="${nonce}">
// The popup cut its opener (see the connect page): tell the site's shell over a same-origin channel.
new BroadcastChannel(${JSON.stringify(API_CONNECTED_MESSAGE)}).postMessage(${JSON.stringify({ apiId })});
setTimeout(() => window.close(), 300);
</script>`
    : "";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.25rem;color:#1f2330}h1{font-size:1.25rem}</style>
</head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${notify}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`,
      "Set-Cookie": setCookie,
    },
  });
}
