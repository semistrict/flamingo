import {
  doNames,
  isGenericAgentDisplayName,
  slugifyMentionHandle,
  type ActorAgentContext,
  type AuditActor,
  type AuditSource,
  type AuthContext,
  type MemberContext,
} from "@flamingo/protocol";
import { holdsOwnerRole } from "@flamingo/core";
import type { FlamingoSession } from "../bouncer.ts";
import type { Env } from "../env.ts";
import { assertDatabaseGrant, currentMember, databaseRoles } from "./guards.ts";

export interface ResolveAuthOptions {
  orgId?: string;
  token: string | null;
  /** Expected audience origin for first-party Bouncer ID tokens (e.g. https://flamingo.semistrict.com). */
  origin?: string;
  /** Expected RFC 8707 resource URI for Bouncer OAuth 2.1 `at+jwt` access tokens (e.g. https://flamingo.semistrict.com/mcp). */
  resource?: string;
  databaseId?: string;
  sessionId?: string;
  /** Skip the eager `DATABASE_DO.getPrincipalRoles` RPC when the next call immediately hydrates roles in `DatabaseDO`. */
  skipDatabaseRoles?: boolean;
  /** When true (used by `/mcp`), ONLY OAuth 2.1 bearer tokens (Bouncer `at+jwt` or Flamingo `flgo_`) are accepted. */
  requireOAuthOnly?: boolean;
  /** Optional agent identity hint (e.g. from MCP `clientInfo.name` or `X-Flamingo-Agent-Name`). */
  agentHint?: { id?: string; name: string; kind?: "coding" | "runtime"; explicit?: boolean } | null;
}

export async function buildAuthFromVerified(
  env: Env,
  input: {
    orgId: string;
    principalId: string;
    principalType: AuthContext["principalType"];
    issuer: string | null;
    scopes: string[];
    agentKind?: "coding" | "runtime";
    extraRoles?: string[];
    databaseId?: string;
    sessionId?: string;
    skipDatabaseRoles?: boolean;
    claims: Record<string, unknown>;
    expiresAt?: number | null;
    temporary?: boolean;
    temporaryExpiresAt?: number | null;
    agentHint?: { id?: string; name: string; kind?: "coding" | "runtime"; explicit?: boolean } | null;
  },
): Promise<AuthContext> {
  const memberStub = env.MEMBER_DO.getByName(doNames.member(input.orgId, input.principalId));
  const existingMember = await currentMember(env, input.orgId, input.principalId);
  let member: MemberContext;
  if (!existingMember) {
    const created = await memberStub.upsertMember({
      orgId: input.orgId,
      principalId: input.principalId,
      principalType: input.principalType,
      roles: input.extraRoles && input.extraRoles.length > 0 ? input.extraRoles : ["member"],
      siteGrants: ["*"],
    });
    member = { id: created.memberId, roles: [...created.roles], siteGrants: [...created.siteGrants] };
  } else {
    member = {
      ...existingMember,
      roles:
        input.extraRoles && input.extraRoles.length > 0
          ? [...new Set([...existingMember.roles, ...input.extraRoles])]
          : [...existingMember.roles],
      siteGrants: [...existingMember.siteGrants],
    };
  }

  const teams = member.teams ?? [];
  const isGuest = member.isGuest || member.roles.includes("guest");
  let siteRoles: string[] = [];
  let session: AuthContext["session"] = null;
  if (input.databaseId) {
    if (input.skipDatabaseRoles && !input.sessionId) {
      assertDatabaseGrant({ uid: input.principalId, member }, input.databaseId);
    } else {
      siteRoles = await databaseRoles(
        env,
        { orgId: input.orgId, uid: input.principalId, member, teams, isGuest },
        input.databaseId,
      );
    }
    if (input.sessionId) {
      const dbStub = env.DATABASE_DO.getByName(doNames.site(input.orgId, input.databaseId));
      const isAdmin = input.principalType === "service" || holdsOwnerRole([...member.roles, ...siteRoles]);
      session = await dbStub.resolveSessionForCaller(input.sessionId, input.principalId, isAdmin);
    }
  }

  const claimAgentName =
    (typeof input.claims.agent_name === "string" && input.claims.agent_name.trim()) ||
    (typeof input.claims.client_name === "string" && input.claims.client_name.trim()) ||
    null;
  const hintName = input.agentHint?.name?.trim() || null;
  const resolvedAgentName =
    (input.agentHint?.explicit && hintName && !isGenericAgentDisplayName(hintName) ? hintName : null) ??
    (claimAgentName && !isGenericAgentDisplayName(claimAgentName) ? claimAgentName : null) ??
    (hintName && !isGenericAgentDisplayName(hintName) ? hintName : null) ??
    claimAgentName ??
    hintName ??
    null;
  const resolvedAgentHandle = resolvedAgentName ? slugifyMentionHandle(resolvedAgentName) : null;
  const claimClientId =
    typeof input.claims.client_id === "string" && input.claims.client_id.trim()
      ? input.claims.client_id.trim()
      : null;

  let actorAgent: ActorAgentContext | null = null;
  if (input.principalType === "agent") {
    const name = resolvedAgentName || input.principalId;
    const handle = slugifyMentionHandle(name);
    const id =
      input.agentHint?.explicit || isGenericAgentDisplayName(claimAgentName)
        ? `mcp_${handle}`
        : input.principalId;
    actorAgent = {
      id,
      name,
      handle,
      kind: input.agentKind ?? "runtime",
    };
  } else if (resolvedAgentName) {
    actorAgent = {
      id:
        input.agentHint?.id ||
        (isGenericAgentDisplayName(claimAgentName) ? null : claimClientId) ||
        `mcp_${resolvedAgentHandle}`,
      name: resolvedAgentName,
      handle: resolvedAgentHandle!,
      kind: input.agentHint?.kind ?? "coding",
    };
  }

  const claimExpMs =
    typeof input.claims.exp === "number" && Number.isFinite(input.claims.exp)
      ? Math.floor(input.claims.exp * 1000)
      : null;
  const expiresAt = input.expiresAt !== undefined ? input.expiresAt : claimExpMs;

  const auth: AuthContext & { credentialGuest: boolean } = {
    orgId: input.orgId,
    principalType: input.principalType,
    uid: input.principalId,
    issuer: input.issuer,
    member: { ...member, teams, isGuest },
    teams,
    isGuest,
    credentialGuest: input.extraRoles?.includes("guest") ?? false,
    siteRoles,
    agent:
      input.principalType === "agent"
        ? {
            id: input.principalId,
            kind: input.agentKind ?? "runtime",
            scopes: input.scopes,
            name: resolvedAgentName,
            handle: resolvedAgentHandle,
          }
        : null,
    actorAgent,
    session,
    claims: input.claims,
    scopes: input.scopes,
    ...(expiresAt !== null ? { expiresAt } : {}),
    ...(input.temporary ? { temporary: true, temporaryExpiresAt: input.temporaryExpiresAt ?? null } : {}),
  };
  return auth;
}

/** Build an immutable AuditActor stamp from a verified AuthContext and transport source. */
export function auditActorFromAuth(auth: AuthContext, source: AuditSource): AuditActor {
  const claimName =
    typeof auth.claims.name === "string"
      ? auth.claims.name
      : typeof auth.claims.preferred_username === "string"
        ? auth.claims.preferred_username
        : typeof auth.claims.email === "string"
          ? auth.claims.email
          : null;
  const actClaim =
    auth.claims.act && typeof auth.claims.act === "object" && !Array.isArray(auth.claims.act)
      ? (auth.claims.act as { sub?: unknown })
      : null;
  const impersonatedBy = typeof actClaim?.sub === "string" && actClaim.sub.trim() ? actClaim.sub.trim() : null;
  const agent = auth.actorAgent ?? auth.agent;
  return {
    id: auth.uid,
    type: auth.principalType,
    ...(claimName ? { name: claimName } : {}),
    ...(impersonatedBy ? { impersonatedBy } : {}),
    ...(agent?.id ? { agentId: agent.id } : {}),
    ...(agent?.name ? { agentName: agent.name } : {}),
    ...(agent?.kind ? { agentKind: agent.kind } : {}),
    ...(auth.session?.id ? { sessionId: auth.session.id } : {}),
    ...(auth.session?.participants?.length ? { participants: auth.session.participants } : {}),
    source,
  };
}

/** Build an AuditActor stamp for a signed-in Flamingo Console user. */
export function auditActorFromSession(session: FlamingoSession): AuditActor {
  return {
    id: session.userId,
    type: "user",
    ...(session.name || session.username ? { name: session.name ?? session.username } : {}),
    ...(session.impersonating ? { impersonatedBy: session.impersonating.actorSub } : {}),
    source: "console",
  };
}
