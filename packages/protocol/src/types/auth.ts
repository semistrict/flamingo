import { z } from "zod";
import type { MemberTeamSummary } from "../teams.ts";

/* ----------------------------- Auth, Agents & Sessions ----------------------------- */

export type PrincipalType = "user" | "agent" | "service";

interface AgentContext {
  id: string;
  kind: "coding" | "runtime";
  scopes: string[];
  name?: string | null;
  handle?: string | null;
}

/**
 * Identity of an agent acting directly or on behalf of an authenticated user (e.g. an
 * interactive coding agent connected over OAuth 2.1 `/mcp`).
 */
export interface ActorAgentContext {
  id: string;
  name: string;
  handle: string;
  kind: "coding" | "runtime";
}

export interface DatabaseAgentInfo {
  id: string;
  name: string;
  handle: string;
  kind: "coding" | "runtime";
  lastSeenAt: string;
}

export interface MemberContext {
  teams?: MemberTeamSummary[];
  isGuest?: boolean;
  id: string;
  roles: string[];
  dbGrants: string[];
  /** The member's live embed grants, as their MemberDO reports them (see {@link AuthContext.embedGrantId}). */
  embedGrants?: string[];
}

/** An app a member has allowed to show Flamingo pages signed in as them. */
export interface EmbeddingApp {
  origin: string;
  allowedAt: string;
  expiresAt: string;
}

export type AgentSessionStatus = "active" | "paused" | "closed";

export interface AgentSessionRecord {
  id: string;
  agentId: string;
  participants: string[]; // 0..N human usr_... IDs
  status: AgentSessionStatus;
  metadata: Record<string, unknown>;
  /** Ed25519 public key (JWK) that signs all `$identity` attestations minted by this session. */
  publicKeyJwk?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface AuthRoleSimulation {
  /** Exact effective roles to test as (replaces org + database roles for Security Rules and owner checks). */
  roles: string[];
  /** Optional simulated principal UID (defaults to the caller's own UID). */
  uid?: string;
  /** Optional simulated display name exposed via `site.info().viewer.name`, `$actor`, and `request.auth.token.flamingo.display_name`. */
  displayName?: string;
  /** Optional simulated principal type (`user` default, or `agent`). */
  principalType?: "user" | "agent";
  /** Real caller UID who authorized this simulation (re-verified against MemberDO and DatabaseDO on every request). */
  authorizedByUid: string;
  /** Principal type of the real caller who authorized this simulation (`user`, `agent`, or `service`). */
  authorizedByPrincipalType?: PrincipalType;
}

export interface AuthContext {
  teams?: MemberTeamSummary[];
  isGuest?: boolean;
  /** Set by the outside API broker only for a real browser session. */
  personalSession?: boolean;
  /**
   * Set for a page's viewer inside another app: the grant they gave that app. Every membership
   * refresh requires it to be live still, so revoking it ends open pages too.
   */
  embedGrantId?: string;
  orgId: string;
  principalType: PrincipalType;
  uid: string | null;
  issuer: string | null;
  member: MemberContext | null;
  /** Database-scoped roles (e.g. 'owner', 'editor', 'viewer') within the target DatabaseDO. */
  dbRoles: string[];
  agent: AgentContext | null;
  /** Optional active agent metadata (populated for both headless agents and interactive MCP coding agents). */
  actorAgent?: ActorAgentContext | null;
  /** Server-stamped built-in Flamingo Shell surface (e.g. `"comments"`). Never forgeable by hosted pages. */
  surface?: "comments" | null;
  /**
   * Non-null when a stored binding (`flamingo:bindings/<bindingId>`) makes the request for this
   * caller: trusted server code, like a service key, so Security Rules do not apply (they govern
   * direct access from outside). Only the code runner sets it; never take it from a request.
   */
  bindingId?: string | null;
  session: Pick<AgentSessionRecord, "id" | "agentId" | "participants" | "status"> | null;
  claims: Record<string, unknown>;
  scopes: string[];
  /** Verified credential expiration timestamp in Unix milliseconds (`null`/omitted if non-expiring). */
  expiresAt?: number | null;
  /** True while the caller is authenticated as an unclaimed temporary ("burner") account. */
  temporary?: boolean;
  /** Unix timestamp in milliseconds when an unclaimed temporary account expires. */
  temporaryExpiresAt?: number | null;
  /** When true ("View as member"), opt out of owner/admin rule bypass for this request. */
  enforceRules?: boolean;
  /**
   * Server-verified preview/test role simulation minted only for a database owner.
   * Replaces effective roles (and optionally UID/display name) for hosted-site preview and automation.
   */
  roleSimulation?: AuthRoleSimulation | null;
}

const audienceId = z.string().trim().min(1);
export const OidcAudienceSchema = z.union([audienceId, z.array(audienceId).min(1)]);

export const OidcProviderConfigSchema = z.object({
  id: z.string().min(1),
  issuer: z.string().url(),
  jwksUri: z.string().url(),
  audience: OidcAudienceSchema,
  claimMap: z
    .object({
      uid: z.string().default("sub"),
      roles: z.string().optional(),
      email: z.string().optional(),
    })
    .default({ uid: "sub" }),
});
export type OidcProviderConfig = z.infer<typeof OidcProviderConfigSchema>;

const CreateSessionSchema = z.object({
  id: z.string().min(1).optional(),
  agentId: z.string().min(1),
  participants: z.array(z.string().min(1)).default([]),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type CreateSessionInput = z.infer<typeof CreateSessionSchema>;
