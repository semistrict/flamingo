import { handleConnectionManager, describeRequest, memberLabel } from "./connections.ts";
import { handleApiResourceRoute } from "./api-resources.ts";
import { htmlPage } from "../html-page.ts";
import { accountOwner, probeProvider, providerFor, sharedApi, type SharedApiCallPlan } from "../dos/shared-api.ts";
import { denied, type Registration } from "../dos/connections.ts";
import {
  API_CONNECTED_MESSAGE,
  doNames,
  FlamingoError,
  hasScope,
  matchProviderByHosts,
  toFlamingoError,
  type AuthContext,
  type PageApiStatus,
} from "@flamingo/protocol";
import { getAtFieldPath, sha256Hex, signAwsRequest, toBase64Url, validateAwsServiceHost } from "@flamingo/core";
import { requestTokens, usesPkce } from "../oauth-tokens.ts";
import type { Env } from "../env.ts";

import { bearerTokenFrom, buildCookieHeader, clearCookieHeader, jsonError, parseCookies, readBoundedBytes, readBoundedText } from "../http.ts";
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
const SHARED_REQUEST_HEADERS = new Set(["content-type", "accept", "accept-language", "if-none-match"]);
const SHARED_RESPONSE_HEADERS = new Set(["content-type", "etag", "retry-after"]);
const BLOCKED_X_RESPONSE_HEADERS = new Set(["x-frame-options", "x-xss-protection", "x-content-type-options", "x-dns-prefetch-control"]);

const MIN_SCRUBBED_SECRET_LENGTH = 6;
const AUTH_SCHEME_PREFIX_RE = /^(?:bearer|basic|token|api[-_]?key)\s+(.+)$/i;

function forwardedResponseHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return FORWARDED_RESPONSE_HEADERS.has(lower) || (lower.startsWith("x-") && !BLOCKED_X_RESPONSE_HEADERS.has(lower));
}

function collectCredentialTokens(credentials: SharedApiCallPlan): string[] {
  const tokens = new Set<string>();
  const add = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed.length < MIN_SCRUBBED_SECRET_LENGTH) return;
    tokens.add(trimmed);
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed) tokens.add(encoded);
    const formEncoded = new URLSearchParams([["k", trimmed]]).toString().slice(2);
    if (formEncoded !== trimmed) tokens.add(formEncoded);
  };

  for (const value of credentials.secretValues ?? []) {
    add(value);
    const schemeMatch = AUTH_SCHEME_PREFIX_RE.exec(value.trim());
    if (schemeMatch?.[1]) add(schemeMatch[1]);
  }
  if (credentials.awsSigV4) {
    add(credentials.awsSigV4.credentials.secretAccessKey);
    if (credentials.awsSigV4.credentials.sessionToken) {
      add(credentials.awsSigV4.credentials.sessionToken);
    }
  }
  return [...tokens];
}

function headerContainsSecret(value: string, secretTokens: readonly string[]): boolean {
  if (secretTokens.length === 0) return false;
  const variants = [value];
  try {
    const uriDecoded = decodeURIComponent(value);
    if (uriDecoded !== value) variants.push(uriDecoded);
  } catch {
    // Malformed percent-encoding: fall back to raw/encoded token matching.
  }
  if (value.includes("+")) {
    try {
      const formDecoded = decodeURIComponent(value.replaceAll("+", " "));
      if (!variants.includes(formDecoded)) variants.push(formDecoded);
    } catch {
      // Malformed percent-encoding: ignore form-decoded variant.
    }
  }
  return secretTokens.some((token) => variants.some((variant) => variant.includes(token)));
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
  approval?: string;
}

export async function handleApiRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname === API_OAUTH_CALLBACK_PATH && request.method === "GET") {
    return finishConnect(request, env, url);
  }
  const manager = await handleConnectionManager(request, env, url);
  if (manager) return manager;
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
    if (apiId && action === "connect" && extra.length === 0 && ["GET", "POST"].includes(request.method)) {
      return await startConnect(request, env, url, scope, apiId);
    }
    if (apiId && action === "connection" && extra.length === 0 && request.method === "DELETE") {
      if (request.headers.has("X-Flamingo-Shared-View")) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "Shared view sessions cannot disconnect API connections.");
      }
      const auth = await apiCaller(request, env, scope, "data:write");
      return Response.json(await databaseStub(env, scope).disconnectApi(auth, apiId), {
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (apiId && extra.length === 0) {
      const resourceResponse = await handleApiResourceRoute(request, env, url, scope, apiId, action);
      if (resourceResponse) return resourceResponse;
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
  const hasBearer = Boolean(bearerTokenFrom(request));
  if (!hasBearer && !request.headers.has(SITE_REQUEST_HEADER)) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Browser calls to this API must come from a hosted site (send the ${SITE_REQUEST_HEADER} header), or use a bearer token.`,
    );
  }
  const { auth, session } = await resolveSiteViewer(env, request, scope);
  if (!hasScope(auth, requiredScope)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `This token lacks the '${requiredScope}' scope.`, {
      details: { requiredScope },
    });
  }
  return { ...auth, personalSession: Boolean(session) && !request.headers.has("X-Flamingo-Shared-View") };
}

/** Connecting an account stores credentials others may use: it needs `data:write`. */
function assertConnectScope(auth: AuthContext): void {
  if (!hasScope(auth, "data:write")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'data:write' scope.", {
      details: { requiredScope: "data:write" },
    });
  }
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
  return callInstalledApi(env, auth, scope, new Request(target, request), request.headers.get("X-Flamingo-Api") ?? undefined);
}

/**
 * Send `request` (an https:// URL of an installed API's host) as `auth`: authorize it against
 * the API's allowlists and `allow invoke` rules, add the credential (refreshing OAuth tokens),
 * and return the API's response. Shared by the HTTP proxy and MCP `apis_fetch`.
 */
/** Maximum request body buffered by `/apis/proxy/*` (keeps peak Worker memory well below 128 MiB). */
export const MAX_API_PROXY_BODY_BYTES = 10 * 1024 * 1024;
/** How much of a failed upstream response's body the database log keeps. */
const FAILED_BODY_LOG_BYTES = 2_048;

function apiProxyBodyTooLarge(byteLength?: number): FlamingoError {
  return new FlamingoError(
    "ASSET_TOO_LARGE",
    `API proxy request body exceeds the ${MAX_API_PROXY_BODY_BYTES} byte limit.`,
    {
      details: {
        maxBytes: MAX_API_PROXY_BODY_BYTES,
        ...(byteLength !== undefined ? { byteLength } : {}),
      },
      hint: "Reduce the API proxy request body to 10 MiB or less.",
    },
  );
}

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
  api?: string,
): Promise<Response> {
  const target = new URL(request.url);
  if (target.protocol !== "https:" || target.port || target.username || target.password) {
    throw new FlamingoError("INVALID_QUERY", `Outside APIs are called over https:// on the default port (got '${target.origin}').`);
  }
  const db = databaseStub(env, scope);
  const hasBodyMethod = request.method !== "GET" && request.method !== "HEAD";
  if (hasBodyMethod) {
    const rawContentLength = request.headers.get("Content-Length");
    if (rawContentLength !== null) {
      const contentLength = Number(rawContentLength.trim());
      if (Number.isFinite(contentLength) && contentLength > MAX_API_PROXY_BODY_BYTES) {
        await request.body?.cancel().catch(() => undefined);
        throw apiProxyBodyTooLarge(contentLength);
      }
    }
  }
  let rawBody: Uint8Array | undefined;
  const provider = matchProviderByHosts([target.hostname]);

  const sendAttempt = async (forceRefresh: boolean): Promise<{ credentials: SharedApiCallPlan; outgoingTarget: URL; upstream: Response }> => {
    const credentials = (await db.planApiCall(auth, {
      ...(api !== undefined ? { api } : {}),
      host: target.hostname,
      path: target.pathname,
      method: request.method,
      ...(forceRefresh ? { forceRefresh: true } : {}),
    })) as SharedApiCallPlan;

    if (hasBodyMethod && rawBody === undefined) {
      const bytes = await readBoundedBytes(request.body, MAX_API_PROXY_BODY_BYTES + 1);
      if (bytes === null) {
        throw apiProxyBodyTooLarge();
      }
      rawBody = bytes;
    }
    let body: Uint8Array | undefined = rawBody;

    const headers = new Headers(provider?.defaultHeaders);
    for (const [name, value] of request.headers) {
      const lower = name.toLowerCase();
      if (
        credentials.shared &&
        !SHARED_REQUEST_HEADERS.has(lower) &&
        !provider?.allowedRequestHeaders?.includes(lower)
      ) {
        continue;
      }
      if (DROPPED_REQUEST_HEADERS.has(lower) || DROPPED_REQUEST_HEADER_PREFIXES.some((p) => lower.startsWith(p))) continue;
      headers.set(name, value);
    }
    if (credentials.tools?.length) {
      if (!body || target.search) denied("Use an MCP tool call without query parameters.");
      let call;
      try { call = JSON.parse(new TextDecoder().decode(body)); } catch { denied("Expected a JSON MCP tool call."); }
      if (call?.jsonrpc !== "2.0" || call.method !== "tools/call" || !credentials.tools.includes(call.params?.name) ||
          !["string", "number"].includes(typeof call.id)) denied("This MCP tool is outside the approved grant.");
      // Forward one canonical call. Extra fields and batches cannot introduce more operations.
      body = new TextEncoder().encode(JSON.stringify({
        jsonrpc: "2.0", id: call.id, method: "tools/call",
        params: { name: call.params.name, arguments: call.params.arguments ?? {} },
      }));
      headers.set("Content-Type", "application/json");
      headers.set("Accept", "application/json, text/event-stream");
    }

    const outgoingTarget = new URL(target);
    for (const [name, value] of Object.entries(credentials.headers)) headers.set(name, value);
    for (const [name, value] of Object.entries(credentials.query)) outgoingTarget.searchParams.set(name, value);

    let outgoingHeaders = headers;
    if (credentials.awsSigV4) {
      const validated = validateAwsServiceHost(
        outgoingTarget.hostname,
        credentials.awsSigV4.region,
      );
      headers.delete("authorization");
      headers.delete("x-amz-date");
      headers.delete("x-amz-security-token");
      headers.delete("x-amz-content-sha256");
      const signed = await signAwsRequest({
        method: request.method,
        url: outgoingTarget,
        headers,
        body,
        service: validated.service,
        region: validated.signingRegion,
        credentials: credentials.awsSigV4.credentials,
      });
      outgoingHeaders = signed.headers;
    }

    try {
      const upstream = await fetch(outgoingTarget, {
        method: request.method,
        headers: outgoingHeaders,
        body: body as BodyInit | undefined,
        redirect: "manual",
      });
      return { credentials, outgoingTarget, upstream };
    } catch (err) {
      const message = credentials.shared ? "The provider could not be reached." : `${outgoingTarget.hostname} could not be reached: ${String(err)}`;
      await recordApiFailure(db, auth, { apiId: credentials.apiId, method: request.method, url: credentials.shared ? outgoingTarget.origin : loggedUrl(outgoingTarget, credentials.query), status: null, message });
      throw new FlamingoError("UPSTREAM_UNAVAILABLE", message);
    }
  };

  let attempt = await sendAttempt(false);
  if (attempt.upstream.status === 401 && attempt.credentials.clientCredentials) {
    await attempt.upstream.body?.cancel().catch(() => undefined);
    attempt = await sendAttempt(true);
  }
  const { credentials, outgoingTarget, upstream } = attempt;

  if (upstream.status >= 400) {
    await recordApiFailure(db, auth, {
      apiId: credentials.apiId,
      method: request.method,
      url: credentials.shared ? outgoingTarget.origin : loggedUrl(outgoingTarget, credentials.query),
      status: upstream.status,
      message: `${request.method} ${outgoingTarget.hostname}${outgoingTarget.pathname} returned ${upstream.status} ${upstream.statusText}`.trim(),
      ...(credentials.shared ? {} : { body: (await readBoundedText(upstream.clone(), FAILED_BODY_LOG_BYTES)).text }),
    });
  }
  const hasSecretQuery = credentials.hasSecretQuery ?? Object.keys(credentials.query).length > 0;
  const secretTokens = collectCredentialTokens(credentials);
  const responseHeaders = new Headers({ "Cache-Control": "no-store" });
  for (const [name, value] of upstream.headers) {
    const lower = name.toLowerCase();
    if (credentials.shared && !SHARED_RESPONSE_HEADERS.has(lower) && !provider?.allowedResponseHeaders?.includes(lower)) continue;
    // Pagination and redirect URLs may repeat injected secret query credentials.
    if (hasSecretQuery && (lower === "link" || lower === "location")) continue;
    if (credentials.shared && lower === "location") continue;
    if (!forwardedResponseHeader(name)) continue;
    if (headerContainsSecret(value, secretTokens)) continue;
    responseHeaders.set(name, value);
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
  const { auth, session } = await resolveSiteViewer(env, request, scope);
  assertConnectScope(auth);
  const db = databaseStub(env, scope);
  const consumer = await db.viewerConnection(auth, apiId);
  let approval: string | undefined;
  let start;
  if (consumer) {
    if (!session) denied("Connect from a signed-in browser.");
    const api = await sharedApi(env, { ...auth, personalSession: true }, consumer);
    start = api.start();
    const member = accountOwner(env, auth);
    const status = await member.accountStatus(api.account);
    if (request.method === "GET") {
      const nonce = await member.beginApproval(api.account);
      const ticket = await sealJson(env, "api-consent", { nonce, uid: auth.uid, binding: api.binding });
      const meta = await env.ORG_DO.getByName(doNames.org(scope.orgId)).getDatabaseMeta(scope.databaseId);
      if (api.registration.kind !== "oauth2") denied();
      const preset = providerFor(api.registration);
      const provider = escapeHtml(preset?.name ?? api.registration.host);
      const maintainers = await Promise.all(api.maintainers.map(id => memberLabel(env, id)));
      const label = status.label ? escapeHtml(status.label) : "your " + provider + " account";
      const siteName = escapeHtml(meta?.name ?? "this site");
      return htmlPage({ title: "Approve account access", body: `<main style="overflow-wrap:anywhere">
        <strong style="color:#e5487f">Flamingo · Account access</strong>
        <h1>Allow ${siteName} to use ${label}?</h1>
        ${describeRequest(consumer)}
        <p>${provider} application maintained by ${escapeHtml(maintainers.filter(Boolean).join(", ") || "an organization member")}</p>
        ${preset?.id === "google-workspace" ? "<p>Google also provides your account identity and email for account matching.</p>" : ""}
        <p>Continue to ${provider} to verify your account and permissions for ${siteName}.</p>
        <form method="post"><input type="hidden" name="ticket" value="${escapeHtml(ticket)}">
        <button name="decision" value="authorize">Continue to ${provider}</button>
        <button name="decision" value="cancel" style="background:transparent;color:inherit;border:1px solid #8886">Cancel</button></form></main>` });
    }
    if (request.headers.get("Origin") !== url.origin) denied();
    const form = await request.formData();
    const ticket = await unsealJson<{ nonce: string; uid: string; binding: string }>(env, "api-consent", String(form.get("ticket")));
    if (!ticket || ticket.uid !== auth.uid || ticket.binding !== api.binding) denied("Start the sign-in again.");
    const decision = form.get("decision");
    if (decision === "cancel") {
      await member.cancelApproval(ticket.nonce);
      return htmlPage({ title: "Cancelled", body: "<p>Access declined. You can close this window.</p>" });
    }
    if (decision !== "authorize") denied("Authorize this account with the provider first.");
    approval = ticket.nonce;
  } else {
    if (request.method !== "GET") denied();
    start = await db.apiOAuthStart(auth, apiId);
  }
  const verifier = usesPkce(start) ? toBase64Url(crypto.getRandomValues(new Uint8Array(32))) : "";
  const state = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const authorize = new URL(start.authorizeUrl);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("client_id", start.clientId);
  authorize.searchParams.set("redirect_uri", `${url.origin}${API_OAUTH_CALLBACK_PATH}`);
  authorize.searchParams.set("state", state);
  if (verifier) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    authorize.searchParams.set("code_challenge", toBase64Url(new Uint8Array(digest)));
    authorize.searchParams.set("code_challenge_method", "S256");
  }
  if (start.scopes.length > 0) authorize.searchParams.set(start.scopeParam, start.scopes.join(start.scopeSeparator));
  for (const [name, value] of Object.entries(start.authorizeParams)) {
    if (name !== "code_challenge" && name !== "code_challenge_method") authorize.searchParams.set(name, value);
  }

  const sealed = await sealJson(env, "api-oauth-state", {
    ...scope,
    apiId,
    principal: start.principal,
    ...(approval ? { approval } : {}),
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
        "Set-Cookie": buildCookieHeader(approval ? OAUTH_STATE_COOKIE + "_" + state : OAUTH_STATE_COOKIE, sealed, {
          maxAge: OAUTH_STATE_TTL_MS / 1000,
          secure: url.protocol === "https:",
          path: API_OAUTH_CALLBACK_PATH,
        }),
      },
    },
  );
}

async function providerIdentity(registration: Registration, accessToken: string, response: Record<string, unknown>) {
  if (registration.kind !== "oauth2") denied();
  const provider = providerFor(registration);
  const identity = provider?.oauth?.identity;
  let profile = response;
  if (identity?.source !== "token_response") {
    const endpoint = provider?.probe ?? (registration.userInfoUrl && { url: registration.userInfoUrl, method: "GET" as const });
    // Without a stable identity never carry old consents over to a new authorization.
    if (!endpoint) return { subject: crypto.randomUUID(), label: registration.host };
    const result = await probeProvider(endpoint, registration, accessToken).catch(() => null);
    if (!result?.ok || !result.data) denied("Could not verify your provider identity.");
    profile = result.data;
  }
  const subject = getAtFieldPath(profile, identity?.subjectPath ?? registration.subjectField ?? "sub");
  const labelPath = identity ? identity.labelPath : registration.labelField ?? "email";
  const label = labelPath && getAtFieldPath(profile, labelPath);
  if (!(typeof subject === "string" && subject.trim()) && !Number.isSafeInteger(subject)) {
    denied("The provider did not identify the account.");
  }
  return { subject: String(subject), label: typeof label === "string" && label.trim() ? label : registration.host };
}

async function finishConnect(request: Request, env: Env, url: URL): Promise<Response> {
  const cookies = parseCookies(request);
  const state = url.searchParams.get("state") ?? "";
  const scoped = OAUTH_STATE_COOKIE + "_" + state;
  const cookie = /^[a-zA-Z0-9_-]{22}$/.test(state) && cookies[scoped] ? scoped : OAUTH_STATE_COOKIE;
  const clearState = clearCookieHeader(cookie, url.protocol === "https:", API_OAUTH_CALLBACK_PATH);
  try {
    const raw = cookies[cookie];
    const saved = raw ? await unsealJson<OAuthState>(env, "api-oauth-state", raw) : null;
    if (!saved || saved.state !== url.searchParams.get("state") || saved.exp <= Date.now()) {
      throw new FlamingoError("UNAUTHENTICATED", "This sign-in expired or was started in another browser. Start it again.");
    }
    if (url.searchParams.has("error")) {
      throw new FlamingoError("UNAUTHENTICATED", "The provider did not connect the account.");
    }
    const code = url.searchParams.get("code");
    if (!code) throw new FlamingoError("INVALID_QUERY", "The provider returned no authorization code.");

    const scope = { orgId: saved.orgId, databaseId: saved.databaseId };
    const { auth, session } = await resolveSiteViewer(env, request, scope);
    assertConnectScope(auth);
    const db = databaseStub(env, scope);
    const currentApi = async () => {
      if (!session || !saved || saved.principal !== auth.uid) denied();
      const consumer = await db.viewerConnection(auth, saved.apiId);
      if (!consumer) denied();
      const api = await sharedApi(env, { ...auth, personalSession: true }, consumer);
      if ((await sha256Hex(api.binding)) !== saved.binding) denied("This approval is stale. Start again.");
      return api;
    };
    const shared = saved.approval ? await currentApi() : null;
    if (shared && saved.approval) await accountOwner(env, auth).checkApproval(shared.account, saved.approval);
    const client = shared ? await shared.client() : await db.apiOAuthClient(auth, saved.apiId, saved.principal);
    if ((await sha256Hex(client.binding)) !== saved.binding) {
      throw new FlamingoError("UNAUTHENTICATED", "This API changed while you were signing in. Connect it again.");
    }
    const { tokens, response } = await requestTokens(client, {
      grant_type: "authorization_code",
      code,
      redirect_uri: `${url.origin}${API_OAUTH_CALLBACK_PATH}`,
      ...(saved.verifier && { code_verifier: saved.verifier }),
    }, shared?.start().scopes);
    if (shared && saved.approval) {
      const identity = await providerIdentity(shared.registration, tokens.accessToken, response);
      await currentApi();
      await accountOwner(env, auth).approveAccount(shared.account, saved.approval, { identity, tokens });
    } else {
      await db.storeApiConnection(auth, saved.apiId, saved.principal, tokens, client.binding);
    }
    return callbackPage(200, "Connected", `Your account is connected. You can close this window.`, saved.apiId, clearState, shared ? scope.databaseId : undefined);
  } catch (err) {
    const flg = toFlamingoError(err);
    return callbackPage(flg.status, "Not connected", `${flg.message} ${flg.hint}`, null, clearState);
  }
}

function callbackPage(status: number, title: string, message: string, apiId: string | null, setCookie: string, databaseId?: string): Response {
  const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const notify = apiId
    ? `<script nonce="${nonce}">
// The popup cut its opener (see the connect page): tell the site's shell over a same-origin channel.
new BroadcastChannel(${JSON.stringify(API_CONNECTED_MESSAGE)}).postMessage(${JSON.stringify({ apiId, databaseId }).replaceAll("<", "\\u003c")});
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
      ...(setCookie ? { "Set-Cookie": setCookie } : {}),
    },
  });
}
