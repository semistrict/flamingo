import { doNames, FlamingoError } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { bearerTokenFrom } from "../http.ts";
import {
  buildSubdomainSetCookies,
  extractRawCookie,
  resolvePrimaryOrigin,
  withSubdomainSessionCookie,
} from "../lib/site-url.ts";
import { resolveAuthContext, resolveAuthFromBouncerSession } from "../auth.ts";
import { provisionBouncerTemporaryAccount, readBouncerSession } from "../bouncer.ts";

export async function handleAuthRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname === "/auth/temporary") {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
    }
    const rawText = (await request.text()).trim();
    let body: Record<string, unknown> = {};
    if (rawText) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new FlamingoError("INVALID_QUERY", "Request body for POST /auth/temporary must be a JSON object (or empty).");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new FlamingoError("INVALID_QUERY", "Request body for POST /auth/temporary must be a JSON object.");
      }
      body = parsed as Record<string, unknown>;
    }
    const workspaceName =
      typeof body.workspace_name === "string"
        ? body.workspace_name.trim() || undefined
        : typeof body.workspaceName === "string"
          ? body.workspaceName.trim() || undefined
          : undefined;
    const agentName =
      typeof body.agent_name === "string"
        ? body.agent_name.trim() || undefined
        : typeof body.agentName === "string"
          ? body.agentName.trim() || undefined
          : undefined;
    const provisioned = await provisionBouncerTemporaryAccount(env, url.origin, request, {
      ...(workspaceName ? { workspaceName } : {}),
      ...(agentName ? { agentName } : {}),
    });
    return Response.json(
      {
        access_token: provisioned.accessToken,
        token_type: provisioned.tokenType,
        expires_in: provisioned.expiresIn,
        expires_at: provisioned.expiresAt,
        claim_url: provisioned.claimUrl,
        org_id: provisioned.orgId,
        temporary: true,
        next: `Use 'Authorization: Bearer ${provisioned.accessToken}' with POST ${url.origin}/v1/commands/<command> (discover commands at GET ${url.origin}/v1/commands). Share claim_url with a human to keep this workspace permanently.`,
      },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (url.pathname === "/auth/me" && request.method === "GET") {
    const bearer = bearerTokenFrom(request);
    if (bearer) {
      const auth = await resolveAuthContext(env, {
        orgId: url.searchParams.get("org_id") ?? undefined,
        token: bearer,
        origin: url.origin,
      });
      const orgStub = env.ORG_DO.getByName(doNames.org(auth.orgId));
      const overview = await orgStub.getOverview(auth);
      return Response.json(
        {
          authenticated: true,
          authMethod: "bearer",
          user: {
            id: auth.uid,
            principalType: auth.principalType,
            issuer: auth.issuer,
            roles: auth.member?.roles ?? [],
            claims: auth.claims,
            ...(auth.temporary
              ? {
                  temporary: true,
                  temporaryExpiresAt:
                    auth.temporaryExpiresAt !== undefined && auth.temporaryExpiresAt !== null
                      ? new Date(auth.temporaryExpiresAt).toISOString()
                      : null,
                }
              : {}),
          },
          org: overview,
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    const sessionRequest = withSubdomainSessionCookie(request, env, url);
    const { session, setCookie } = await readBouncerSession(sessionRequest, env, { refresh: true });
    const scopedCookies = buildSubdomainSetCookies(setCookie, env, url, {
      verifiedHostSessionValue: session ? extractRawCookie(request, "__Host-bouncer_session") : null,
      hasScopedSessionCookie: extractRawCookie(request, "__Secure-bouncer_session") !== null,
    });
    const headers = new Headers({ "Cache-Control": "no-store" });
    for (const cookie of scopedCookies) headers.append("Set-Cookie", cookie);
    if (!session) {
      return Response.json(
        { authenticated: false, loginUrl: `${resolvePrimaryOrigin(env, url)}/auth/login` },
        { headers },
      );
    }
    const auth = await resolveAuthFromBouncerSession(env, session);
    const overview = await env.ORG_DO.getByName(doNames.org(session.orgId)).getOverview(auth);
    return Response.json(
      {
        authenticated: true,
        authMethod: "bouncer_session",
        user: {
          id: session.userId,
          bouncerSub: session.bouncerSub,
          issuer: session.issuer,
          name: session.name,
          username: session.username,
          roles: session.roles,
          permissions: session.permissions,
          bouncerOrgId: session.bouncerOrgId,
          orgName: session.orgName,
          superadmin: session.appAdmin,
          sessionId: session.sessionId,
          impersonating: session.impersonating,
          ...(session.temporary
            ? {
                temporary: true,
                temporaryExpiresAt:
                  session.temporaryExpiresAt !== null
                    ? new Date(session.temporaryExpiresAt * 1000).toISOString()
                    : null,
              }
            : {}),
        },
        org: overview,
      },
      { headers },
    );
  }
  return null;
}
