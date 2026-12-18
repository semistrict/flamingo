import type { BouncerOAuthClient } from "@bouncer/client";
import { doNames, FLAMINGO_MCP_SCOPES, FlamingoError } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { actingFor, bouncerApi, bouncerAuth, errorMessage, getBouncerClient } from "./client.ts";
import type { AgentTokenGrant, FlamingoSession } from "./types.ts";

/* ----------------------------- Static OAuth / agent clients ----------------------------- */

/** List pre-registered static OAuth clients from Bouncer for the active org (or app-wide for app admins). */
export async function listBouncerClients(
  env: Env,
  origin: string,
  session: FlamingoSession,
): Promise<{ clients: BouncerOAuthClient[]; error?: string }> {
  try {
    const client = getBouncerClient(env, origin);
    const all = await client.listClients(session.bouncerOrgId ?? undefined, actingFor(session));
    if (session.bouncerOrgId) return { clients: all };
    return {
      clients: all.filter((c) => {
        if (c.org_id) return false;
        const ownerOrg = c.metadata?.flamingo_org_id ?? c.metadata?.flamingo_tenant_id;
        return !ownerOrg || ownerOrg === session.orgId;
      }),
    };
  } catch (err) {
    return { clients: [], error: errorMessage(err, "Unable to load Bouncer clients.") };
  }
}

/** Create a static confidential OAuth 2.1 agent client in Bouncer (with `client_credentials`). */
export async function createBouncerAgentClient(
  env: Env,
  origin: string,
  session: FlamingoSession,
  input: {
    name: string;
    kind: "coding" | "runtime";
    scopes: string[];
  },
): Promise<BouncerOAuthClient> {
  const scopes =
    input.scopes.length === 0 || input.scopes.includes("*")
      ? [...FLAMINGO_MCP_SCOPES]
      : input.scopes;
  const client = getBouncerClient(env, origin);
  const created = await bouncerApi(
    client.createClient(
      {
        client_name: input.name,
        client_type: "confidential",
        token_endpoint_auth_method: "client_secret_post",
        ...(session.bouncerOrgId
          ? { org_id: session.bouncerOrgId }
          : {
              metadata: {
                flamingo_org_id: session.orgId,
                flamingo_owner_id: session.userId,
              },
            }),
        grant_types: ["client_credentials"],
        scopes,
        ...(!client.privateApp ? { allowed_resources: [`${client.origin}/mcp`, client.origin] } : {}),
        role: "member",
        roles: ["member"],
        permissions: scopes,
        agent_name: input.name,
        agent_kind: input.kind,
      },
      actingFor(session),
    ),
  );
  // Link personal-workspace static agents to the creator's personal workspace so `/mcp` and
  // `/rpc` calls resolve into the same workspace instead of an isolated empty org.
  if (!session.bouncerOrgId) {
    const agentPrincipalId = `agt_${created.client_id}`;
    await Promise.all([
      env.USER_DO.getByName(doNames.user(agentPrincipalId)).linkOrg(session.orgId),
      env.MEMBER_DO.getByName(doNames.member(session.orgId, agentPrincipalId)).upsertMember({
        orgId: session.orgId,
        principalId: agentPrincipalId,
        principalType: "agent",
        roles: ["agent", "member"],
        dbGrants: ["*"],
      }),
    ]);
  }
  return created;
}

/** Permanently delete a static agent client in Bouncer. */
export async function deleteBouncerAgentClient(
  env: Env,
  origin: string,
  session: FlamingoSession,
  clientId: string,
): Promise<{ deleted: true; client_id: string }> {
  const result = await bouncerApi(getBouncerClient(env, origin).deleteClient(clientId, actingFor(session)));
  if (!session.bouncerOrgId) {
    await env.USER_DO.getByName(doNames.user(`agt_${clientId}`))
      .unlinkOrg(session.orgId)
      .catch(() => {});
  }
  return result;
}

/** Exchange Bouncer `client_credentials` for a verified ML-DSA-65 `at+jwt` bearer token bound to `${origin}/mcp`. */
export async function mintBouncerAgentToken(
  env: Env,
  origin: string,
  input: {
    clientId: string;
    clientSecret: string;
    scope?: string;
  },
): Promise<AgentTokenGrant> {
  const client = getBouncerClient(env, origin);
  const resource = client.privateApp ? await client.getClientId() : `${client.origin}/mcp`;
  const grant = await bouncerAuth(
    "Bouncer client_credentials token exchange failed",
    client.getClientCredentialsToken({
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      ...(!client.privateApp ? { resource } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
      // Agent clients are registered with `token_endpoint_auth_method: "client_secret_post"`.
      authMethod: "client_secret_post",
    }),
  );
  return {
    access_token: grant.accessToken,
    token_type: grant.tokenType,
    expires_in: grant.expiresIn,
    scope: grant.scope || input.scope || "",
    resource,
    token_endpoint: `${client.issuer}/oauth/token`,
  };
}

/** Rotate a Bouncer confidential client's secret and immediately mint a fresh ML-DSA-65 `at+jwt` bearer token. */
export async function rotateAndMintBouncerAgentToken(
  env: Env,
  origin: string,
  session: FlamingoSession,
  clientId: string,
  scope?: string,
): Promise<AgentTokenGrant & { client: BouncerOAuthClient; client_secret: string }> {
  const client = getBouncerClient(env, origin);
  const updated = await bouncerApi(
    client.updateClient(clientId, { rotate_secret: true }, actingFor(session)),
  );
  if (!updated.client_secret) {
    throw new FlamingoError(
      "INTERNAL_ERROR",
      "Bouncer did not return a rotated client_secret for this confidential client.",
    );
  }
  const tok = await mintBouncerAgentToken(env, origin, {
    clientId: updated.client_id,
    clientSecret: updated.client_secret,
    scope: scope ?? (updated.scope || undefined),
  });
  return {
    client: updated,
    client_secret: updated.client_secret,
    ...tok,
  };
}
