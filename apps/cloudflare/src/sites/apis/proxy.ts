import { FlamingoError, matchProviderByHosts, type AuthContext, type SiteApiStatus } from "@flamingo/protocol";
import type { SharedApiCallPlan } from "../../dos/shared-api.ts";
import type { Env } from "../../env.ts";
import { isVouchedFor } from "../../trusted-issuers/issuers.ts";
import { readBoundedText } from "../../http.ts";
import {
  assertProxyContentLength,
  buildOutgoingRequest,
  buildProxyResponseHeaders,
  readProxyBody,
} from "./headers.ts";
import { loggedUrl } from "./scrubbing.ts";
import { apiCaller, databaseStub, type ApiScope } from "./shared.ts";

const HOST_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** How much of a failed upstream response's body the database log keeps. */
const FAILED_BODY_LOG_BYTES = 2_048;

/** Log a failed outside API call in its database; logging never fails the call itself. */
async function recordApiFailure(
  db: ReturnType<typeof databaseStub>,
  auth: AuthContext,
  failure: { apiId: string; method: string; url: string; status: number | null; message: string; body?: string },
): Promise<void> {
  await db.recordApiFailure(auth, failure).catch(() => undefined);
}

export async function listApis(request: Request, env: Env, url: URL, scope: ApiScope): Promise<Response> {
  const auth = await apiCaller(request, env, scope, "data:read");
  const statuses = await databaseStub(env, scope).listPageApis(auth);
  const base = `${url.origin}/v1/orgs/${encodeURIComponent(scope.orgId)}/sites/${encodeURIComponent(scope.databaseId)}/apis`;
  // Connecting takes a browser signed in to Flamingo.
  const canConnect = !isVouchedFor(env, auth);
  const apis: SiteApiStatus[] = statuses.map((s) => ({
    ...s,
    connectUrl: canConnect && s.auth === "oauth2" ? `${base}/${encodeURIComponent(s.id)}/connect` : null,
  }));
  return Response.json({ apis }, { headers: { "Cache-Control": "no-store" } });
}

export async function proxyApiRequest(
  request: Request,
  env: Env,
  url: URL,
  scope: ApiScope,
  hostAndPath: string,
): Promise<Response> {
  const slash = hostAndPath.indexOf("/");
  const host = slash === -1 ? hostAndPath : hostAndPath.slice(0, slash);
  if (!HOST_RE.test(host)) {
    throw new FlamingoError("INVALID_QUERY", `'${host}' is not a hostname.`);
  }
  const target = new URL(`https://${host}${slash === -1 ? "/" : hostAndPath.slice(slash)}${url.search}`);
  const auth = await apiCaller(request, env, scope, "data:write");
  return callInstalledApi(
    env,
    auth,
    scope,
    new Request(target, request),
    request.headers.get("X-Flamingo-Api") ?? undefined,
  );
}

/**
 * Send `request` (an https:// URL of an installed API's host) as `auth`: authorize it against
 * the API's allowlists and `allow invoke` rules, add the credential (refreshing OAuth tokens),
 * and return the API's response. Shared by the HTTP proxy and MCP `apis_fetch`.
 */
export async function callInstalledApi(
  env: Env,
  auth: AuthContext,
  scope: ApiScope,
  request: Request,
  api?: string,
): Promise<Response> {
  const target = new URL(request.url);
  if (target.protocol !== "https:" || target.port || target.username || target.password) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Outside APIs are called over https:// on the default port (got '${target.origin}').`,
    );
  }
  const db = databaseStub(env, scope);
  const hasBodyMethod = request.method !== "GET" && request.method !== "HEAD";
  if (hasBodyMethod) {
    await assertProxyContentLength(request);
  }
  let rawBody: Uint8Array | undefined;
  const provider = matchProviderByHosts([target.hostname]);

  const sendAttempt = async (
    forceRefresh: boolean,
  ): Promise<{ credentials: SharedApiCallPlan; outgoingTarget: URL; upstream: Response }> => {
    const credentials = (await db.planApiCall(auth, {
      ...(api !== undefined ? { api } : {}),
      host: target.hostname,
      path: target.pathname,
      method: request.method,
      ...(forceRefresh ? { forceRefresh: true } : {}),
    })) as SharedApiCallPlan;

    if (hasBodyMethod && rawBody === undefined) {
      rawBody = await readProxyBody(request);
    }

    const { outgoingTarget, outgoingHeaders, body } = await buildOutgoingRequest(
      request,
      target,
      credentials,
      provider,
      rawBody,
    );

    try {
      const upstream = await fetch(outgoingTarget, {
        method: request.method,
        headers: outgoingHeaders,
        body: body as BodyInit | undefined,
        redirect: "manual",
      });
      return { credentials, outgoingTarget, upstream };
    } catch (err) {
      const message = credentials.shared
        ? "The provider could not be reached."
        : `${outgoingTarget.hostname} could not be reached: ${String(err)}`;
      await recordApiFailure(db, auth, {
        apiId: credentials.apiId,
        method: request.method,
        url: credentials.shared ? outgoingTarget.origin : loggedUrl(outgoingTarget, credentials.query),
        status: null,
        message,
      });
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
  const responseHeaders = buildProxyResponseHeaders(upstream.headers, credentials, provider);
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
}
