import { doNames, FlamingoError } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { bearerTokenFrom, jsonError } from "../http.ts";
import { resolvePrimaryOrigin } from "../lib/site-url.ts";
import { resolveAuthContext, resolveAuthFromBouncerSession } from "../auth.ts";
import { provisionBouncerTemporaryAccount } from "../bouncer.ts";
import { getSignInProvider, readSignInSession, SignInSessionError } from "../sign-in/index.ts";

export async function handleAuthRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname === "/auth/temporary") {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
    }
    const provider = getSignInProvider(env);
    if (!provider.capabilities.temporaryAccounts) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        "Temporary workspaces are not enabled on this Flamingo deployment.",
        { hint: "Sign in at /auth/login or use an OAuth 2.1 access token." },
      );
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
    const headers = new Headers({ "Cache-Control": "no-store" });
    let session: Awaited<ReturnType<typeof readSignInSession>>["session"];
    try {
      const result = await readSignInSession(request, env, { refresh: true });
      session = result.session;
      for (const cookie of result.setCookie) headers.append("Set-Cookie", cookie);
    } catch (err) {
      if (err instanceof SignInSessionError) {
        for (const cookie of err.setCookie) headers.append("Set-Cookie", cookie);
        return jsonError(err.cause, headers);
      }
      throw err;
    }
    if (!session) {
      return Response.json(
        { authenticated: false, loginUrl: `${resolvePrimaryOrigin(env, url)}/auth/login` },
        { headers },
      );
    }
    try {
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
    } catch (err) {
      return jsonError(err, headers);
    }
  }
  return null;
}
