import { BINDING_SOCKET_HEADER, PRE_AUTH_HEADER } from "../realtime-headers.ts";
import { PENDING_AUTH_HEADER } from "../dos/live-query/types.ts";
import { EMBED_PARAMETER, THREAD_HEADER, doNames, FlamingoError, hasScope, isValidSiteId } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { bearerTokenFrom, isSameOriginRequest } from "../http.ts";
import { resolveAuthContext, threadAuth } from "../auth.ts";
import { sitePreviewCookieFrom } from "../sites/preview-token.ts";
import { resolveSitePreviewCookie, siteViewerAuth } from "../sites/viewer.ts";
import { apiSession } from "./shared.ts";

const REALTIME_PATTERN = new URLPattern({
  pathname: "/v1/orgs/:orgId/sites/:siteId/realtime",
});
const REALTIME_ORG_ID_RE = /^org_[A-Za-z0-9_-]{1,80}$/;

export async function handleRealtimeRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  // Hibernating WebSocket LiveQuery Upgrade -> DatabaseDO
  const rtMatch = REALTIME_PATTERN.exec(url);
  if (rtMatch) {
    const orgId = rtMatch.pathname.groups.orgId!;
    const databaseId = rtMatch.pathname.groups.siteId!;
    const rtToken = bearerTokenFrom(request) ?? url.searchParams.get("token");
    const rtSessionId =
      request.headers.get("X-Flamingo-Session") ??
      url.searchParams.get("sessionId") ??
      undefined;
    const rawAgentName = (
      request.headers.get("X-Flamingo-Agent-Name") ??
      url.searchParams.get("agentName") ??
      ""
    ).trim();
    const rtAgentHint = rawAgentName
      ? { name: rawAgentName.slice(0, 80), kind: "coding" as const, explicit: true }
      : undefined;
    // Browsers let any site open WebSockets: only same-origin pages may use the session cookie.
    // An embedded page's shell never goes by the cookie: it authenticates with its grant once open.
    const sameOrigin = isSameOriginRequest(request, url) && !url.searchParams.has(EMBED_PARAMETER);
    const preview =
      !rtToken && sameOrigin
        ? await resolveSitePreviewCookie(env, sitePreviewCookieFrom(request), { orgId, databaseId })
        : null;
    const session = !rtToken && !preview && sameOrigin ? await apiSession(request, env) : null;

    const dbStub = env.DATABASE_DO.getByName(doNames.site(orgId, databaseId));
    const headers = new Headers(request.headers);
    // Only the code runner opens a binding's socket, never a client.
    headers.delete(BINDING_SOCKET_HEADER);
    headers.delete(PENDING_AUTH_HEADER);

    if (!rtToken && !preview && !session) {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        await siteViewerAuth(env, null, { orgId, databaseId, sessionId: rtSessionId });
      }
      // Refuse unauthenticated upgrades for malformed or non-existent sites before touching DatabaseDO.
      if (!REALTIME_ORG_ID_RE.test(orgId) || !isValidSiteId(databaseId)) {
        await siteViewerAuth(env, null, { orgId, databaseId, sessionId: rtSessionId });
      }
      const existingDb = await env.ORG_DO.getByName(doNames.org(orgId))
        .getDatabaseMeta(databaseId)
        .catch(() => null);
      if (!existingDb) {
        await siteViewerAuth(env, null, { orgId, databaseId, sessionId: rtSessionId });
      }
      // Allow external/cross-origin token clients (e.g. `@flamingo/client` with `getToken`)
      // to upgrade into a restricted pending-auth state and authenticate via `{ op: "auth", token }`.
      headers.delete(PRE_AUTH_HEADER);
      headers.set(PENDING_AUTH_HEADER, "1");
      return await dbStub.fetch(new Request(request.url, { method: request.method, headers }));
    }

    const auth = rtToken
      ? await resolveAuthContext(env, {
          orgId,
          databaseId,
          token: rtToken,
          origin: url.origin,
          sessionId: rtSessionId,
          ...(rtAgentHint ? { agentHint: rtAgentHint } : {}),
        })
      : preview
        ? preview.auth
        : await siteViewerAuth(env, session, { orgId, databaseId, sessionId: rtSessionId });

    if (!hasScope(auth, "data:read")) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'data:read' scope.", {
        details: { requiredScope: "data:read" },
      });
    }

    const enforceRules = url.searchParams.get("enforceRules") === "1";
    const effectiveAuth = enforceRules ? { ...auth, enforceRules: true } : auth;

    const bind = rtToken ? threadAuth(env, effectiveAuth, request.headers.get(THREAD_HEADER)) : undefined;
    const bound = bind ? await bind(databaseId) : effectiveAuth;
    headers.set(PRE_AUTH_HEADER, JSON.stringify(bound));
    return await dbStub.fetch(new Request(request.url, { method: request.method, headers }));
  }
  return null;
}
