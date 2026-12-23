import { FlamingoError } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { jsonError } from "../http.ts";
import { handleApiResourceRoute } from "./api-resources.ts";
import { handleConnectionManager } from "./connections.ts";
import { finishConnect, startConnect } from "./apis/oauth.ts";
import { listApis, proxyApiRequest } from "./apis/proxy.ts";
import { API_OAUTH_CALLBACK_PATH, apiCaller, databaseStub } from "./apis/shared.ts";

export { API_OAUTH_CALLBACK_PATH, MAX_API_PROXY_BODY_BYTES } from "./apis/shared.ts";
export { callInstalledApi } from "./apis/proxy.ts";

/**
 * HTTP API for outside APIs installed in `flamingo:apis`:
 * - `GET  /v1/orgs/:orgId/sites/:siteId/apis`: APIs the caller may invoke, with OAuth connection status.
 * - `ANY  /v1/orgs/:orgId/sites/:siteId/apis/proxy/<host>/<path>`: forward a request, adding the credential.
 * - `GET  /v1/orgs/:orgId/sites/:siteId/apis/:apiId/connect`: start the OAuth sign-in (a popup navigation).
 * - `DELETE /v1/orgs/:orgId/sites/:siteId/apis/:apiId/connection`: forget the caller's connection.
 * - `GET  /oauth/apis/callback`: the OAuth redirect URI (fixed, to register with providers).
 *
 * Callers authenticate with a bearer token, or (hosted sites' shells) the session cookie plus the
 * `X-Flamingo-Site` header, which cross-site requests cannot send.
 */

const APIS_RE = /^\/v1\/orgs\/([^/]+)\/sites\/([^/]+)\/apis(?:\/(.*))?$/;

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
      return await proxyApiRequest(request, env, url, scope, rest.slice("proxy/".length));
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
