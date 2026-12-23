import {
  doNames,
  FlamingoError,
  OrgThemeInputSchema,
  resolveOrgTheme,
  type OrgThemeInput,
  type OrgThemeRecord,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { assertOrgAdmin, auditActorFromSession, resolveAuthFromBouncerSession } from "../auth.ts";
import {
  createBouncerAgentClient,
  createBouncerOrg,
  createBouncerOrgInvitation,
  deleteBouncerAgentClient,
  mintBouncerAgentToken,
  revokeBouncerOrgInvitation,
  rotateAndMintBouncerAgentToken,
  updateBouncerOrg,
} from "../bouncer.ts";
import { getSignInProvider } from "../sign-in/index.ts";
import { requireApiSession, parseBouncerOrgCreateInput, parseBouncerOrgUpdateInput } from "./shared.ts";

function requireProviderCapability(
  env: Env,
  capability: "manageOrgs" | "manageClients",
  what: string,
): void {
  const provider = getSignInProvider(env);
  if (!provider.capabilities[capability]) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `${what} is not supported when signing in with ${provider.name}.`,
      { hint: `Manage this directly in ${provider.name}.` },
    );
  }
}

const CONSOLE_AGENT_TOKEN_RE = /^\/api\/console\/agents\/([^/]+)\/token$/;
const CONSOLE_AGENT_DELETE_RE = /^\/api\/console\/agents\/([^/]+)$/;
const CONSOLE_ORG_RE = /^\/api\/console\/orgs\/([^/]+)$/;
const CONSOLE_INVITE_DELETE_RE = /^\/api\/console\/orgs\/invitations\/([^/]+)$/;

function assertNotImpersonating(session: { impersonating: unknown }, action: string): void {
  if (session.impersonating) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `Cannot ${action} while impersonating.`, {
      hint: "Stop impersonating first.",
    });
  }
}

export async function handleConsoleIdentityRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname === "/api/console/api-keys" && request.method === "POST") {
    const session = await requireApiSession(request, env, "issue an API key");
    assertNotImpersonating(session, "issue an API key");
    const orgStub = env.ORG_DO.getByName(doNames.org(session.orgId));
    const key = await orgStub.issueApiKey({
      principalId: session.userId,
      principalType: "user",
      scopes: ["*"],
      actor: auditActorFromSession(session),
    });
    return Response.json(key, { status: 201, headers: { "Cache-Control": "no-store" } });
  }

  if (url.pathname === "/api/console/agents" && request.method === "POST") {
    requireProviderCapability(env, "manageClients", "OAuth agent client management");
    const session = await requireApiSession(request, env, "register an agent");
    assertNotImpersonating(session, "register an agent");
    const body = (await request.json()) as {
      name?: string;
      kind?: "coding" | "runtime";
      scopes?: string[];
    };
    if (!body.name?.trim()) {
      throw new FlamingoError("INVALID_QUERY", "Agent 'name' is required.");
    }
    const client = await createBouncerAgentClient(env, url.origin, session, {
      name: body.name.trim(),
      kind: body.kind ?? "coding",
      scopes: body.scopes ?? ["*"],
    });
    if (!client.client_secret) {
      throw new FlamingoError(
        "INTERNAL_ERROR",
        "Bouncer created the agent client without returning client_secret.",
      );
    }
    const tokenRes = await mintBouncerAgentToken(env, url.origin, {
      clientId: client.client_id,
      clientSecret: client.client_secret,
      scope: client.scope || undefined,
    });
    const headers = new Headers({ "Cache-Control": "no-store" });
    return Response.json(
      {
        agentId: `agt_${client.client_id}`,
        clientId: client.client_id,
        clientSecret: client.client_secret,
        name: client.agent_name ?? client.client_name,
        kind: client.agent_kind ?? (body.kind ?? "coding"),
        scopes: client.scopes,
        orgId: client.org_id,
        accessToken: tokenRes.access_token,
        expiresIn: tokenRes.expires_in,
        resource: tokenRes.resource,
        tokenEndpoint: tokenRes.token_endpoint,
      },
      { status: 201, headers },
    );
  }

  const agentTokenMatch = CONSOLE_AGENT_TOKEN_RE.exec(url.pathname);
  if (agentTokenMatch && request.method === "POST") {
    requireProviderCapability(env, "manageClients", "OAuth agent client management");
    const session = await requireApiSession(request, env, "mint agent tokens");
    assertNotImpersonating(session, "mint agent tokens");
    const clientId = decodeURIComponent(agentTokenMatch[1]!);
    const body = (await request.json().catch(() => ({}))) as {
      clientSecret?: string;
      rotate?: boolean;
      scope?: string;
    };
    const headers = new Headers({ "Cache-Control": "no-store" });
    if (body.clientSecret && !body.rotate) {
      const tok = await mintBouncerAgentToken(env, url.origin, {
        clientId,
        clientSecret: body.clientSecret,
        scope: body.scope,
      });
      return Response.json(
        {
          clientId,
          accessToken: tok.access_token,
          expiresIn: tok.expires_in,
          scope: tok.scope,
          resource: tok.resource,
          tokenEndpoint: tok.token_endpoint,
          rotated: false,
        },
        { headers },
      );
    }
    const rotated = await rotateAndMintBouncerAgentToken(
      env,
      url.origin,
      session,
      clientId,
      body.scope,
    );
    return Response.json(
      {
        clientId: rotated.client.client_id,
        clientSecret: rotated.client_secret,
        accessToken: rotated.access_token,
        expiresIn: rotated.expires_in,
        scope: rotated.scope,
        resource: rotated.resource,
        tokenEndpoint: rotated.token_endpoint,
        rotated: true,
      },
      { headers },
    );
  }

  const agentDeleteMatch = CONSOLE_AGENT_DELETE_RE.exec(url.pathname);
  if (agentDeleteMatch && request.method === "DELETE") {
    requireProviderCapability(env, "manageClients", "OAuth agent client management");
    const session = await requireApiSession(request, env, "revoke agent clients");
    const clientId = decodeURIComponent(agentDeleteMatch[1]!);
    const deleted = await deleteBouncerAgentClient(env, url.origin, session, clientId);
    return Response.json(deleted, { headers: { "Cache-Control": "no-store" } });
  }

  // Console Organization management (Bouncer Orgs + instant org switching + coworker invites)
  // Switching organizations is Bouncer's `POST /auth/switch-org` (handleBouncerRequest).
  if (url.pathname === "/api/console/orgs" && request.method === "POST") {
    requireProviderCapability(env, "manageOrgs", "Organization management");
    const session = await requireApiSession(request, env, "create an organization");
    assertNotImpersonating(session, "create an organization");
    const input = parseBouncerOrgCreateInput(await request.json().catch(() => null));
    if ((input.domains !== undefined || input.auto_join_domains !== undefined) && !session.appAdmin) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        "Only Flamingo superadmins can configure organization auto-join domains.",
      );
    }
    const created = await createBouncerOrg(env, url.origin, session, input);
    return Response.json({ organization: created }, { status: 201, headers: { "Cache-Control": "no-store" } });
  }

  const consoleOrgMatch = CONSOLE_ORG_RE.exec(url.pathname);
  if (consoleOrgMatch && request.method === "PATCH") {
    requireProviderCapability(env, "manageOrgs", "Organization management");
    const session = await requireApiSession(request, env, "update an organization");
    const orgId = decodeURIComponent(consoleOrgMatch[1]!);
    if (session.impersonating && orgId !== session.bouncerOrgId) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        "While impersonating, organization edits are restricted to the active organization.",
      );
    }
    const patch = parseBouncerOrgUpdateInput(await request.json().catch(() => null));
    if ((patch.domains !== undefined || patch.auto_join_domains !== undefined) && !session.appAdmin) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        "Only Flamingo superadmins can configure organization auto-join domains.",
      );
    }
    const updated = await updateBouncerOrg(env, url.origin, session, orgId, patch);
    return Response.json({ organization: updated }, { headers: { "Cache-Control": "no-store" } });
  }

  if (url.pathname === "/api/console/orgs/invitations" && request.method === "POST") {
    requireProviderCapability(env, "manageOrgs", "Organization invitations");
    const session = await requireApiSession(request, env, "invite members");
    assertNotImpersonating(session, "invite members");
    const body = (await request.json()) as { email?: string; role?: string };
    if (!body.email?.trim()) {
      throw new FlamingoError("INVALID_QUERY", "Coworker 'email' is required.");
    }
    const invite = await createBouncerOrgInvitation(env, url.origin, session, {
      email: body.email.trim(),
      role: body.role?.trim() || "member",
    });
    const headers = new Headers({ "Cache-Control": "no-store" });
    return Response.json(invite, { status: 201, headers });
  }

  const inviteDeleteMatch = CONSOLE_INVITE_DELETE_RE.exec(url.pathname);
  if (inviteDeleteMatch && request.method === "DELETE") {
    requireProviderCapability(env, "manageOrgs", "Organization invitations");
    const session = await requireApiSession(request, env, "revoke invitations");
    const invitationId = decodeURIComponent(inviteDeleteMatch[1]!);
    const revoked = await revokeBouncerOrgInvitation(env, url.origin, session, invitationId);
    return Response.json(revoked, { headers: { "Cache-Control": "no-store" } });
  }

  if (url.pathname === "/api/console/org/theme" && request.method === "GET") {
    const session = await requireApiSession(request, env, "read organization styling");
    const record = (await env.ORG_DO.getByName(doNames.org(session.orgId)).getOrgTheme()) as OrgThemeRecord | null;
    return Response.json(resolveOrgTheme(record), { headers: { "Cache-Control": "no-store" } });
  }

  if (url.pathname === "/api/console/org/theme" && (request.method === "PUT" || request.method === "DELETE")) {
    const session = await requireApiSession(request, env, "customize organization styling");
    const auth = await resolveAuthFromBouncerSession(env, session);
    await assertOrgAdmin(env, auth, "customize organization styling");
    let theme: OrgThemeInput | null = null;
    if (request.method === "PUT") {
      const raw = (await request.json().catch(() => null)) as { theme?: unknown } | null;
      if (raw === null || !("theme" in raw)) {
        throw new FlamingoError("INVALID_QUERY", "Request body must be JSON with a 'theme' object (or null to reset).");
      }
      if (raw.theme !== null) {
        const parsed = OrgThemeInputSchema.safeParse(raw.theme);
        if (!parsed.success) {
          throw new FlamingoError(
            "INVALID_QUERY",
            `Invalid organization theme: ${parsed.error.issues.map((i) => `${i.path.join(".") || "theme"}: ${i.message}`).join("; ")}`,
          );
        }
        theme = parsed.data;
      }
    }
    const { record } = (await env.ORG_DO.getByName(doNames.org(session.orgId)).setOrgTheme(
      theme,
      session.userId,
      auditActorFromSession(session),
    )) as { record: OrgThemeRecord | null; version: number };
    return Response.json(resolveOrgTheme(record), { headers: { "Cache-Control": "no-store" } });
  }
  return null;
}
