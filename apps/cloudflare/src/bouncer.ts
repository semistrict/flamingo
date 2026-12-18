import {
  BouncerClient,
  BouncerError,
  claimsToUser,
  DEFAULT_BOUNCER_ISSUER,
  type BouncerAccessTokenClaims,
  type BouncerClientConfig,
  type BouncerIdTokenClaims,
  type BouncerOAuthClient,
  type BouncerUser,
  type ManagementRequestOptions,
} from "@bouncer/client";
import {
  doNames,
  FLAMINGO_ADMIN_SCOPES,
  FLAMINGO_MCP_SCOPES,
  FlamingoError,
  normalizeScopes,
  type ErrorCode,
} from "@flamingo/protocol";
import { sha256Hex } from "@flamingo/core";
import type { Env } from "./env.ts";
import { jsonError } from "./http.ts";
import { resolvePrimaryOrigin, resolveSessionCookieDomain } from "./lib/site-url.ts";

/** Bouncer-native admin impersonation details derived from RFC 8693 `user.act` and `actor`. */
export interface FlamingoImpersonation {
  actorSub: string;
  actorName: string | null;
  /** True when the admin entered an organization as themselves (`act.sub === sub`). */
  selfOrgView: boolean;
  targetSub: string;
  targetUserId: string;
  targetName: string | null;
  bouncerOrgId: string | null;
  orgId: string;
  orgName: string | null;
  roles: string[];
}

/** Bouncer role -> permission policy, sealed into `/.well-known/bouncer.json`. */
const FLAMINGO_BOUNCER_ROLES: Record<string, string[]> = {
  admin: [...FLAMINGO_MCP_SCOPES, ...FLAMINGO_ADMIN_SCOPES, "connections:manage"],
  member: [...FLAMINGO_MCP_SCOPES, "connections:manage"],
};

export interface BouncerAppearancePalette {
  background?: string;
  card?: string;
  primary?: string;
  accent?: string;
  border?: string;
}

export interface BouncerAppearanceFonts {
  display?: string;
  sans?: string;
  mono?: string;
}

export interface BouncerAppearanceConfig {
  style?: "brutal" | "clean" | "flat";
  radius?: "none" | "sm" | "md" | "lg" | "full";
  colorScheme?: "auto" | "light" | "dark";
  backgroundStyle?: "solid" | "gradient" | "mesh";
  fonts?: BouncerAppearanceFonts;
  light?: BouncerAppearancePalette;
  dark?: BouncerAppearancePalette;
  iconUrl?: string;
  backgroundImageUrl?: string;
}

/**
 * Bouncer login & consent UI appearance matching Flamingo's brand tokens
 * (`apps/cloudflare/src/styles.css` and `FLAMINGO_DEFAULT_{DARK,LIGHT}_COLORS` in
 * `packages/protocol/src/theme.ts`).
 */
export const FLAMINGO_BOUNCER_APPEARANCE: BouncerAppearanceConfig = {
  style: "clean",
  radius: "lg",
  colorScheme: "auto",
  backgroundStyle: "gradient",
  fonts: {
    display: "Inter",
    sans: "Inter",
    mono: "JetBrains Mono",
  },
  light: {
    background: "#f9fafd",
    card: "#ffffff",
    primary: "#d42281",
    accent: "#ea580c",
    border: "#d9dce3",
  },
  dark: {
    background: "#070a10",
    card: "#0f131b",
    primary: "#f855a2",
    accent: "#fb923c",
    border: "#252b38",
  },
};

/** Claims shared by verified Bouncer ID tokens and `at+jwt` access tokens. */
export type BouncerClaims = BouncerIdTokenClaims | BouncerAccessTokenClaims;

/**
 * A Bouncer user as Flamingo sees them: deterministic Flamingo ids derived from Bouncer's
 * `(issuer, sub, org)`, and the roles they hold in that workspace. Built from a browser session
 * or a verified bearer token alike.
 */
export interface FlamingoSession {
  userId: string;
  orgId: string;
  issuer: string;
  /** The user's pairwise Bouncer `sub`: who management API calls act for (`actSub`). */
  bouncerSub: string;
  name: string | null;
  username: string | null;
  roles: string[];
  permissions: string[];
  /** The Bouncer organization (null in a personal workspace); `orgId` is Flamingo's own. */
  bouncerOrgId: string | null;
  orgName: string | null;
  /** Whether Bouncer made this user an admin of Flamingo itself (`app_role`, always false while impersonating). */
  appAdmin: boolean;
  /** Bouncer cookie session ID (pass in `X-Flamingo-Session-Id` on writes to guard cross-tab switches). */
  sessionId: string | null;
  /** Active Bouncer-native admin impersonation (`user.act`), or null for ordinary sessions. */
  impersonating: FlamingoImpersonation | null;
  /** True while this identity is an unclaimed temporary ("burner") account. */
  temporary: boolean;
  /** Unix timestamp (seconds) when an unclaimed temporary account expires, or null. */
  temporaryExpiresAt: number | null;
}

/** A request's browser session (if any) and the `Set-Cookie` values its response must carry. */
export interface BrowserSession {
  session: FlamingoSession | null;
  setCookie: string[];
  sessionMismatch: boolean;
  impersonationEnded: boolean;
}

/* ----------------------------- Bouncer SDK client ----------------------------- */

export function getBouncerIssuerUrl(env: Env): string {
  return (env.BOUNCER_ISSUER || DEFAULT_BOUNCER_ISSUER).replace(/\/+$/, "");
}

/**
 * Whether verified Bouncer claims make the user an admin of Flamingo itself (a superadmin across
 * every organization): Flamingo publishes no admin email list (`admins: []`), so Bouncer sets
 * `app_role: "admin"` exclusively for Bouncer's own superadmins, whatever organization the token
 * is for. Superadmin is for people: agent tokens never qualify.
 */
export function isBouncerAppAdmin(claims: BouncerClaims): boolean {
  if ("actor_type" in claims && claims.actor_type === "agent") return false;
  if ("temporary" in claims && claims.temporary === true) return false;
  return claims.app_role === "admin";
}

function parseOptionalBool(raw: string | undefined): boolean | undefined {
  const v = raw?.trim().toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  return undefined;
}

function parseTemporaryAccountTtlSec(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 300 || n > 86400) return undefined;
  return n;
}

function resolveAppOrigin(env: Env, requestOrOrigin: Request | string): string {
  const configured = env.PUBLIC_ORIGIN?.trim().replace(/\/+$/, "");
  if (configured) return configured;
  const raw = typeof requestOrOrigin === "string" ? requestOrOrigin.trim() : requestOrOrigin.url;
  try {
    return resolvePrimaryOrigin(env, new URL(raw));
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

function isPrivateAppOrigin(origin: string, explicit: boolean | undefined): boolean {
  if (explicit !== undefined) return explicit;
  const parsed = new URL(origin);
  return !(parsed.protocol === "https:" && parsed.port === "");
}

const clientCache = new Map<string, BouncerClient>();

/**
 * Memoized `@bouncer/client` web-app client for Flamingo served at `origin`. Flamingo's policy
 * (orgs, roles, ...) is sealed into `/.well-known/bouncer.json`; the ML-DSA-65 origin key from
 * `BOUNCER_ORIGIN_SEED` signs every token request and seals the browser session cookie.
 *
 * Non-default-HTTPS origins (e.g. `http://localhost:8787`) or deployments with
 * `BOUNCER_PRIVATE_APP=true` register themselves directly with Bouncer as private apps.
 */
export function getBouncerClient(env: Env, origin: string): BouncerClient {
  const seed = env.BOUNCER_ORIGIN_SEED?.trim();
  if (!seed) {
    throw new FlamingoError("INTERNAL_ERROR", "BOUNCER_ORIGIN_SEED is not configured.", {
      hint: "Generate a seed with generateOriginKeyPair() from @bouncer/client and set it as the BOUNCER_ORIGIN_SEED secret.",
    });
  }
  const resolvedOrigin = resolveAppOrigin(env, origin);
  const issuer = getBouncerIssuerUrl(env);
  const orgs = env.BOUNCER_ORGS !== "false";
  const waitlist = env.BOUNCER_WAITLIST?.trim().toLowerCase() !== "false";
  const temporaryAccounts = env.BOUNCER_TEMPORARY_ACCOUNTS !== "false";
  const temporaryAccountTtlSec = temporaryAccounts
    ? parseTemporaryAccountTtlSec(env.BOUNCER_TEMPORARY_ACCOUNT_TTL_SEC)
    : undefined;
  const privateApp = parseOptionalBool(env.BOUNCER_PRIVATE_APP);
  const insecureHttp = env.BOUNCER_INSECURE_HTTP?.trim().toLowerCase() === "true";
  const effectivePrivate = isPrivateAppOrigin(resolvedOrigin, privateApp);
  const cookieDomain = resolveSessionCookieDomain(env, new URL(resolvedOrigin));
  const cacheKey = JSON.stringify([
    issuer,
    resolvedOrigin,
    cookieDomain ?? "",
    orgs,
    waitlist,
    temporaryAccounts,
    temporaryAccountTtlSec ?? null,
    seed,
    privateApp,
    insecureHttp,
  ]);
  let client = clientCache.get(cacheKey);
  if (!client) {
    const webOptions: NonNullable<BouncerClientConfig["web"]> = {
      ...(cookieDomain ? { cookieDomain } : {}),
      // Private apps cannot serve RFC 9728 protected-resource metadata.
      ...(!effectivePrivate
        ? {
            protectedResource: {
              resource: `${resolvedOrigin}/mcp`,
              scopesSupported: ["openid", "offline_access", ...FLAMINGO_MCP_SCOPES, ...FLAMINGO_ADMIN_SCOPES, "connections:manage"],
            },
          }
        : {}),
    };
    const clientConfig: BouncerClientConfig & { appearance: BouncerAppearanceConfig } = {
      origin: resolvedOrigin,
      issuer,
      originKey: { seed },
      name: "Flamingo",
      privacyPolicyUri: `${resolvedOrigin}/privacy`,
      // Sealed into `/.well-known/bouncer.json` once `@bouncer/client` publishes `appearance` support.
      appearance: FLAMINGO_BOUNCER_APPEARANCE,
      waitlist,
      orgs,
      defaultRole: "member",
      roles: FLAMINGO_BOUNCER_ROLES,
      requestName: true,
      requestUsername: true,
      impersonationSupported: true,
      // CLIs sign in with device login or temporary accounts under Flamingo's origin (docs/auth-and-sessions.md).
      nativeClients: true,
      deviceReturnUris: [`${resolvedOrigin}/`],
      ...(temporaryAccounts
        ? {
            temporaryAccounts: true,
            temporaryTokenFormat: "short" as const,
            temporaryAccountPow: "optional" as const,
          }
        : {}),
      ...(temporaryAccountTtlSec !== undefined ? { temporaryAccountTtlSec } : {}),
      offlineAccess: true,
      ...(privateApp !== undefined ? { privateApp } : {}),
      ...(insecureHttp ? { insecureHttp: true } : {}),
      ...(Object.keys(webOptions).length > 0 ? { web: webOptions } : {}),
    };
    client = new BouncerClient(clientConfig);
    clientCache.set(cacheKey, client);
  }
  return client;
}

/* ----------------------------- BouncerError -> FlamingoError ----------------------------- */

/** Map an SDK token/verification failure onto `UNAUTHENTICATED` / `TOKEN_EXPIRED`. */
function toAuthError(err: unknown, label: string): unknown {
  if (!(err instanceof BouncerError)) return err;
  return new FlamingoError(
    err.code === "token_expired" ? "TOKEN_EXPIRED" : "UNAUTHENTICATED",
    `${label}: ${err.message}`,
    { details: { bouncerCode: err.code }, cause: err },
  );
}

/** Map an SDK management-API failure onto Flamingo's canonical error envelope by HTTP status. */
function toApiError(err: unknown): unknown {
  if (!(err instanceof BouncerError)) return err;
  const options = { details: { bouncerCode: err.code }, cause: err };
  switch (err.status) {
    case 401:
      return new FlamingoError("UNAUTHENTICATED", err.message, {
        ...options,
        hint: "Bouncer rejected Flamingo's app token: check that BOUNCER_ORIGIN_SEED matches a key published in /.well-known/bouncer.json.",
      });
    case 403:
      return new FlamingoError("FORBIDDEN_SCOPE", err.message, {
        ...options,
        hint: "Managing Bouncer OAuth clients and organizations requires app admin or org admin (org:manage) permissions.",
      });
    case 404:
      return new FlamingoError("NOT_FOUND", err.message, options);
    case 429:
      return new FlamingoError("RATE_LIMITED", err.message, {
        ...options,
        hint: "Too many requests from this IP or origin. Wait a moment and retry.",
      });
    default:
      return new FlamingoError("INVALID_QUERY", err.message, options);
  }
}

async function bouncerAuth<T>(label: string, op: Promise<T>): Promise<T> {
  try {
    return await op;
  } catch (err) {
    throw toAuthError(err, label);
  }
}

/** Await a Bouncer management API call, translating `BouncerError` into `FlamingoError`. */
async function bouncerApi<T>(op: Promise<T>): Promise<T> {
  try {
    return await op;
  } catch (err) {
    throw toApiError(err);
  }
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

/* ----------------------------- Sign-in routes and browser sessions ----------------------------- */

const ROUTE_ERROR_CODES: Record<number, ErrorCode> = {
  400: "INVALID_QUERY",
  401: "UNAUTHENTICATED",
  403: "FORBIDDEN_SCOPE",
  404: "NOT_FOUND",
  405: "INVALID_QUERY",
  409: "VERSION_CONFLICT",
  503: "UPSTREAM_UNAVAILABLE",
};

/** A failed Bouncer route response re-issued in Flamingo's canonical error envelope, keeping its headers. */
async function inFlamingoEnvelope(response: Response): Promise<Response> {
  const body = (await response.json().catch(() => null)) as { error?: unknown; error_description?: unknown } | null;
  const bouncerError = typeof body?.error === "string" ? body.error : null;
  const description = typeof body?.error_description === "string" ? body.error_description : null;
  const code = ROUTE_ERROR_CODES[response.status] ?? "INTERNAL_ERROR";
  const wrapped = jsonError(
    new FlamingoError(code, description ?? bouncerError ?? `Bouncer route failed with HTTP ${response.status}.`, {
      details: { bouncerError, status: response.status },
      ...(bouncerError === "session_ended" ? { hint: "Sign in again at /auth/login." } : {}),
    }),
  );
  const headers = new Headers(response.headers);
  headers.set("Content-Type", "application/json");
  headers.delete("Content-Length");
  return new Response(wrapped.body, { status: response.status, headers });
}

/**
 * Serve every route Bouncer needs: `/.well-known/bouncer.json`, the RFC 9728 metadata for `/mcp`,
 * and `/auth/login`, `/auth/callback`, `/auth/logout`, `/auth/session`, `/auth/switch-org`,
 * `/auth/impersonate`, `/auth/impersonate/stop`.
 * Returns `null` for any other request. Failures come back in Flamingo's error envelope.
 */
export async function handleBouncerRequest(request: Request, env: Env): Promise<Response | null> {
  const response = await bouncerAuth(
    "Bouncer sign-in",
    getBouncerClient(env, resolveAppOrigin(env, request)).handleRequest(request),
  );
  if (!response || response.status < 400) return response;
  return inFlamingoEnvelope(response);
}

/**
 * The request's browser session (including any Bouncer-native admin impersonation).
 * With `refresh: true` an aging session is refreshed with Bouncer and the response **must** carry
 * `setCookie`: refresh tokens are single use, so dropping the new cookie ends the session at the
 * next refresh. Pass `refresh: false` wherever the response does not forward it (WebSocket
 * upgrades, APIs that never set cookies). Pass `expectSessionId` on writes to reject stale forms
 * from before an impersonation started or ended in another tab.
 */
export async function readBouncerSession(
  request: Request,
  env: Env,
  options: { refresh: boolean; expectSessionId?: string },
): Promise<BrowserSession> {
  const origin = resolveAppOrigin(env, request);
  const { user, actor, sessionId, setCookie, sessionMismatch, impersonationEnded } = await bouncerAuth(
    "Bouncer session",
    getBouncerClient(env, origin).getSession(request, options),
  );
  if (!user) return { session: null, setCookie, sessionMismatch, impersonationEnded };
  const session = await bouncerIdentity(getBouncerIssuerUrl(env), user, { sessionId, actor });
  await provisionBouncerIdentity(env, session, origin);
  return { session, setCookie, sessionMismatch, impersonationEnded };
}

/* ----------------------------- Token verification ----------------------------- */

/**
 * Verify a Bouncer ML-DSA-65 ID token whose audience is Flamingo's `origin`. Bouncer reads
 * Flamingo's policy only from Flamingo's own `/.well-known/bouncer.json`, so its claims need no
 * further binding.
 */
export async function verifyBouncerIdToken(
  env: Env,
  idToken: string,
  origin: string,
): Promise<BouncerIdTokenClaims> {
  return bouncerAuth("Bouncer ID token", getBouncerClient(env, origin).verifyIdToken(idToken));
}

/**
 * Verify a Bouncer OAuth 2.1 access token issued for an RFC 8707 `resource`: an opaque `bat_...`
 * token (introspected) or an ML-DSA-65 `at+jwt` (verified offline). Rejects ID tokens and
 * audience mismatches.
 */
export async function verifyBouncerAccessToken(
  env: Env,
  accessToken: string,
  expectedResource: string,
): Promise<BouncerAccessTokenClaims> {
  const origin = expectedResource
    ? new URL(expectedResource).origin
    : env.PUBLIC_ORIGIN?.trim().replace(/\/+$/, "") ?? "";
  if (!origin) {
    throw new FlamingoError("UNAUTHENTICATED", "Expected resource URI is required to verify access token.");
  }
  const client = getBouncerClient(env, origin);
  return bouncerAuth(
    "Bouncer access token",
    client.privateApp
      ? client.verifyAccessToken(accessToken)
      : client.verifyAccessToken(accessToken, { resource: expectedResource }),
  );
}

/* ----------------------------- Identity and provisioning ----------------------------- */

const KNOWN_SCOPE_SET = new Set<string>([...FLAMINGO_MCP_SCOPES, ...FLAMINGO_ADMIN_SCOPES]);

function resolveMcpScopesFromBouncerClaims(
  claims: BouncerAccessTokenClaims,
  actorType: "user" | "agent",
): string[] {
  const user = claimsToUser(claims);
  const scopeTokens =
    typeof claims.scope === "string" ? claims.scope.split(/\s+/).filter(Boolean) : [];
  // Clients registered with Bouncer before a scope rename still request its earlier name.
  const combined = normalizeScopes([...scopeTokens, ...user.permissions]);
  // Connection administration requires an explicit user OAuth scope. Role permissions,
  // default scopes, wildcard keys and agent credentials do not opt a user in.
  const manage = actorType === "user" && scopeTokens.includes("connections:manage");
  if (combined.includes("*")) return manage ? ["*", "connections:manage"] : ["*"];

  const flamingoScopes = combined.filter((s) => KNOWN_SCOPE_SET.has(s));
  if (manage) flamingoScopes.push("connections:manage");
  if (flamingoScopes.length > 0) return flamingoScopes;

  // Interactive MCP clients (e.g. Claude Code) often request only `openid offline_access` by default;
  // for authenticated human users in their own/chosen org, grant standard workspace MCP scopes
  // (plus `org:manage` only when they hold the org `admin` role or use their personal workspace).
  if (actorType === "user") {
    const isOrgAdmin = !user.orgId || user.roles.includes("admin");
    return isOrgAdmin ? [...FLAMINGO_MCP_SCOPES, ...FLAMINGO_ADMIN_SCOPES] : [...FLAMINGO_MCP_SCOPES];
  }
  return ["org:read", "data:read"];
}

/**
 * The Flamingo org for a Bouncer workspace (`org|<id>`, `personal|<sub>` or `agent|<sub>`).
 * The `tnt_` prefix dates from when organizations were called tenants; it stays because the
 * id names the org's stored data, so a new prefix would start every organization over empty.
 */
export async function deriveUserId(issuer: string, bouncerSub: string): Promise<string> {
  return `usr_${(await sha256Hex(`${issuer}|${bouncerSub}`)).slice(0, 24)}`;
}

async function deriveOrgId(issuer: string, workspace: string): Promise<string> {
  return `tnt_${(await sha256Hex(`${issuer}|${workspace}`)).slice(0, 20)}`;
}

/**
 * Flamingo's view of a Bouncer user: `userId` and `orgId` derived deterministically from
 * `(issuer, sub, org)`, so no lookup is needed. Without an organization the user works in their
 * personal workspace, which they administer.
 */
async function bouncerIdentity(
  issuer: string,
  user: BouncerUser,
  extra?: { sessionId?: string | null; actor?: BouncerUser | null },
): Promise<FlamingoSession> {
  const userId = await deriveUserId(issuer, user.sub);
  const bouncerOrgId = user.orgId ?? null;
  const orgId = await deriveOrgId(issuer, bouncerOrgId ? `org|${bouncerOrgId}` : `personal|${user.sub}`);
  const username = user.username ?? null;
  const name = user.name ?? username;
  const roles = bouncerOrgId
    ? [...new Set(["member", ...user.roles])]
    : [...new Set(["admin", "member", ...user.roles])];
  const impersonating: FlamingoImpersonation | null = user.act
    ? {
        actorSub: user.act.sub,
        actorName: extra?.actor?.name ?? extra?.actor?.username ?? null,
        selfOrgView: user.act.sub === user.sub,
        targetSub: user.sub,
        targetUserId: userId,
        targetName: name,
        bouncerOrgId,
        orgId,
        orgName: user.orgName ?? null,
        roles,
      }
    : null;
  const temporary = user.temporary === true;
  const temporaryExpiresAt =
    temporary && typeof user.temporaryExpiresAt === "number" && Number.isFinite(user.temporaryExpiresAt)
      ? user.temporaryExpiresAt
      : null;
  return {
    userId,
    orgId,
    issuer,
    bouncerSub: user.sub,
    name,
    username,
    roles,
    permissions: user.permissions,
    bouncerOrgId,
    orgName: user.orgName ?? null,
    appAdmin: temporary ? false : user.isAdmin,
    sessionId: extra?.sessionId ?? null,
    impersonating,
    temporary,
    temporaryExpiresAt,
  };
}

/** What was last provisioned per `(userId, orgId)` in this isolate, so unchanged users skip the DO writes. */
const provisioned = new Map<string, string>();
const MAX_PROVISIONED_ENTRIES = 10_000;

/**
 * Create or update the user's `OrgDO`, `UserDO` link, and `MemberDO` (idempotent). Skipped when
 * this isolate already provisioned the same identity, so per-request session reads stay cheap.
 */
async function provisionBouncerIdentity(
  env: Env,
  identity: FlamingoSession,
  appOrigin?: string,
): Promise<void> {
  const key = `${identity.userId}|${identity.orgId}`;
  const fingerprint = JSON.stringify([
    identity.roles,
    identity.name,
    identity.orgName,
    identity.temporary,
    identity.temporaryExpiresAt,
  ]);
  if (provisioned.get(key) === fingerprint) return;

  await env.ORG_DO.getByName(doNames.org(identity.orgId)).initOrg({
    orgId: identity.orgId,
    name: identity.orgName ?? (identity.name ? `${identity.name}'s Workspace` : "Personal Workspace"),
    opsLimit: 250_000,
    temporary: identity.temporary,
    temporaryExpiresAt: identity.temporaryExpiresAt !== null ? identity.temporaryExpiresAt * 1000 : null,
    bouncerOrgId: identity.bouncerOrgId,
    appOrigin: appOrigin ? resolveAppOrigin(env, appOrigin) : env.PUBLIC_ORIGIN?.trim().replace(/\/+$/, "") || null,
  });
  const userStub = env.USER_DO.getByName(doNames.user(identity.userId));
  // The org link is an independent insert. MemberDO defaults new members to
  // all databases and preserves existing grants when dbGrants is omitted.
  await Promise.all([
    userStub.upsertUser({
      userId: identity.userId,
      issuer: identity.issuer,
      externalSub: identity.bouncerSub,
      // During impersonation, preserve any displayName already stored on the target's UserDO.
      ...(identity.impersonating && identity.name === null ? {} : { displayName: identity.name }),
    }),
    userStub.linkOrg(identity.orgId),
    env.MEMBER_DO.getByName(doNames.member(identity.orgId, identity.userId)).upsertMember({
      orgId: identity.orgId,
      principalId: identity.userId,
      principalType: "user",
      roles: identity.roles,
    }),
  ]);

  if (provisioned.size >= MAX_PROVISIONED_ENTRIES) provisioned.clear();
  provisioned.set(key, fingerprint);
}

/** Provision the user behind verified Bouncer user claims (an ID token or a user `at+jwt`). */
export async function syncBouncerIdentityToDos(
  env: Env,
  claims: BouncerClaims,
  appOrigin?: string,
): Promise<FlamingoSession> {
  const identity = await bouncerIdentity(claims.iss.replace(/\/+$/, ""), claimsToUser(claims));
  await provisionBouncerIdentity(env, identity, appOrigin);
  return identity;
}

/**
 * Sync a verified Bouncer `at+jwt` access token (either interactive `user` or `client_credentials` `agent`)
 * to Flamingo's `OrgDO`, `UserDO` (for users), and `MemberDO`.
 */
export async function syncBouncerAccessTokenToDos(
  env: Env,
  claims: BouncerAccessTokenClaims,
  appOrigin?: string,
): Promise<{
  principalId: string;
  principalType: "user" | "agent";
  agentKind?: "coding" | "runtime";
  orgId: string;
  roles: string[];
  scopes: string[];
  temporary: boolean;
  temporaryExpiresAt: number | null;
}> {
  const actorType: "user" | "agent" = claims.actor_type === "agent" ? "agent" : "user";
  const scopes = resolveMcpScopesFromBouncerClaims(claims, actorType);

  if (actorType === "user") {
    const synced = await syncBouncerIdentityToDos(env, claims, appOrigin);
    return {
      principalId: synced.userId,
      principalType: "user",
      orgId: synced.orgId,
      roles: synced.roles,
      scopes,
      temporary: synced.temporary,
      temporaryExpiresAt: synced.temporaryExpiresAt,
    };
  }

  // First-class Agent authenticated via Bouncer `client_credentials`
  const issuer = claims.iss.replace(/\/+$/, "");
  const principalId = claims.sub.startsWith("agt_")
    ? claims.sub
    : `agt_${(await sha256Hex(`${issuer}|${claims.sub}`)).slice(0, 20)}`;

  const { orgId: bouncerOrgId, orgName, roles: bouncerRoles } = claimsToUser(claims);
  // Personal-workspace static agents have no Bouncer `org_id`; link them to their creator's
  // personal workspace via the agent's `UserDO` org links when registered through Flamingo.
  let linkedPersonalOrgId: string | null = null;
  if (!bouncerOrgId) {
    const links = await env.USER_DO.getByName(doNames.user(principalId)).listOrgs();
    linkedPersonalOrgId = links[0]?.orgId ?? null;
  }
  const orgId =
    linkedPersonalOrgId ??
    (await deriveOrgId(issuer, bouncerOrgId ? `org|${bouncerOrgId}` : `agent|${claims.sub}`));
  const roles = [...new Set(["agent", ...bouncerRoles])];

  if (!linkedPersonalOrgId) {
    await env.ORG_DO.getByName(doNames.org(orgId)).initOrg({
      orgId,
      name: orgName ?? (claims.agent_name ? `${claims.agent_name} Workspace` : "Agent Workspace"),
      opsLimit: 250_000,
    });
  }
  await env.MEMBER_DO.getByName(doNames.member(orgId, principalId)).upsertMember({
    orgId,
    principalId,
    principalType: "agent",
    roles,
    dbGrants: ["*"],
  });

  return {
    principalId,
    principalType: "agent",
    agentKind: claims.agent_kind === "coding" ? "coding" : "runtime",
    orgId,
    roles,
    scopes,
    temporary: false,
    temporaryExpiresAt: null,
  };
}

/**
 * Ask Bouncer (using Flamingo's own app token) whether a Bouncer org exists as a claimed/permanent org.
 * Bouncer omits unclaimed temporary orgs from `GET /api/v1/orgs/:orgId` (returning 404), so a 200 OK
 * means the org was claimed and must be promoted rather than purged on expiry.
 */
export async function checkBouncerOrgExists(
  env: Env,
  origin: string,
  bouncerOrgId: string,
): Promise<{ status: "exists"; name: string } | { status: "not_found" } | { status: "error" }> {
  try {
    const org = await getBouncerClient(env, origin).getOrg(bouncerOrgId);
    return { status: "exists", name: org.name };
  } catch (err) {
    if (err instanceof BouncerError && err.status === 404) {
      return { status: "not_found" };
    }
    return { status: "error" };
  }
}

/* ----------------------------- Management API (acting for the signed-in user) ----------------------------- */

/**
 * Management API calls run with Flamingo's app token, which alone has full control of the app's
 * organizations and clients. Every call made for a signed-in user acts for that user instead, so
 * only their own organizations, roles and permissions apply.
 */
function actingFor(session: Pick<FlamingoSession, "temporary" | "bouncerSub">): ManagementRequestOptions {
  if (session.temporary) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      "Temporary workspaces cannot manage Bouncer organizations, invitations, or static OAuth clients.",
      {
        hint: "Claim your temporary workspace via your Bouncer claim URL first.",
      },
    );
  }
  return { actSub: session.bouncerSub };
}

/** The Bouncer organization the session is in, required for org-scoped management calls. */
function requireSessionOrg(session: FlamingoSession): string {
  if (!session.bouncerOrgId) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "Your current session is a personal workspace without a shared Bouncer organization.",
      { hint: "Create a shared organization in the Organization tab first, then invite coworkers." },
    );
  }
  return session.bouncerOrgId;
}

export interface AgentTokenGrant {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
  resource: string;
  token_endpoint: string;
}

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

/* ----------------------------- Organizations ----------------------------- */

export interface BouncerOrgItem {
  id: string;
  name: string;
  slug: string;
  domains: string[];
  auto_join_domains: boolean;
  auto_domain_org: boolean;
  roles: string[];
  status: string;
}

export interface BouncerOrgMemberItem {
  id: string;
  user_sub: string | null;
  status: string;
  role: string;
  roles: string[];
  created_at: number;
}

export interface BouncerOrgInvitationItem {
  id: string;
  invited_hint: string;
  role_slug: string;
  role_slugs: string[];
  state: string;
  accept_invitation_url?: string;
  expires_at: number;
  created_at: number;
}

function roleSlugs(
  membership: { role?: { slug?: string }; roles?: Array<{ slug: string }> } | null | undefined,
): string[] {
  return (
    membership?.roles?.map((r) => r.slug) ??
    (membership?.role?.slug ? [membership.role.slug] : ["member"])
  );
}

export interface BouncerOrgCreateInput {
  name: string;
  slug?: string;
  domains?: string[];
  auto_join_domains?: boolean;
}

export interface BouncerOrgUpdateInput {
  name?: string;
  slug?: string;
  domains?: string[];
  auto_join_domains?: boolean;
}

export interface SuperadminBouncerOrgItem {
  id: string;
  flamingoOrgId: string;
  name: string;
  slug: string;
  domains: string[];
  auto_join_domains: boolean;
  auto_domain_org: boolean;
}

/** Create a Bouncer organization; the signed-in user becomes its admin. */
export async function createBouncerOrg(
  env: Env,
  origin: string,
  session: FlamingoSession,
  input: string | BouncerOrgCreateInput,
): Promise<{
  id: string;
  name: string;
  slug: string;
  domains: string[];
  auto_join_domains: boolean;
  auto_domain_org: boolean;
}> {
  const params = typeof input === "string" ? { name: input } : input;
  const created = await bouncerApi(getBouncerClient(env, origin).createOrg(params, actingFor(session)));
  return {
    id: created.id,
    name: created.name,
    slug: created.slug,
    domains: created.domains ?? [],
    auto_join_domains: Boolean(created.auto_join_domains),
    auto_domain_org: Boolean(created.auto_domain_org),
  };
}

/** Update a Bouncer organization acting for the signed-in user (domains/auto_join_domains require superadmin). */
export async function updateBouncerOrg(
  env: Env,
  origin: string,
  session: FlamingoSession,
  orgId: string,
  patch: BouncerOrgUpdateInput,
): Promise<{
  id: string;
  name: string;
  slug: string;
  domains: string[];
  auto_join_domains: boolean;
  auto_domain_org: boolean;
}> {
  const updated = await bouncerApi(getBouncerClient(env, origin).updateOrg(orgId, patch, actingFor(session)));
  return {
    id: updated.id,
    name: updated.name,
    slug: updated.slug,
    domains: updated.domains ?? [],
    auto_join_domains: Boolean(updated.auto_join_domains),
    auto_domain_org: Boolean(updated.auto_domain_org),
  };
}

/** Superadmin only: list every Bouncer organization in Flamingo (as the app itself). */
export async function listAllBouncerOrgs(
  env: Env,
  origin: string,
): Promise<SuperadminBouncerOrgItem[]> {
  const issuer = getBouncerIssuerUrl(env);
  const entries = await bouncerApi(getBouncerClient(env, origin).listOrgs());
  return Promise.all(
    entries.map(async ({ organization }) => ({
      id: organization.id,
      flamingoOrgId: await deriveOrgId(issuer, `org|${organization.id}`),
      name: organization.name,
      slug: organization.slug,
      domains: organization.domains ?? [],
      auto_join_domains: Boolean(organization.auto_join_domains),
      auto_domain_org: Boolean(organization.auto_domain_org),
    })),
  );
}

/** Superadmin only: create a Bouncer organization as the app itself (no user membership required). */
export async function createBouncerOrgAsApp(
  env: Env,
  origin: string,
  input: BouncerOrgCreateInput,
): Promise<SuperadminBouncerOrgItem> {
  const issuer = getBouncerIssuerUrl(env);
  const created = await bouncerApi(getBouncerClient(env, origin).createOrg(input));
  return {
    id: created.id,
    flamingoOrgId: await deriveOrgId(issuer, `org|${created.id}`),
    name: created.name,
    slug: created.slug,
    domains: created.domains ?? [],
    auto_join_domains: Boolean(created.auto_join_domains),
    auto_domain_org: Boolean(created.auto_domain_org),
  };
}

/** Superadmin only: update any Bouncer organization as the app itself (name, slug, domains, auto_join_domains). */
export async function updateBouncerOrgAsApp(
  env: Env,
  origin: string,
  orgId: string,
  patch: BouncerOrgUpdateInput,
): Promise<SuperadminBouncerOrgItem> {
  const issuer = getBouncerIssuerUrl(env);
  const updated = await bouncerApi(getBouncerClient(env, origin).updateOrg(orgId, patch));
  return {
    id: updated.id,
    flamingoOrgId: await deriveOrgId(issuer, `org|${updated.id}`),
    name: updated.name,
    slug: updated.slug,
    domains: updated.domains ?? [],
    auto_join_domains: Boolean(updated.auto_join_domains),
    auto_domain_org: Boolean(updated.auto_domain_org),
  };
}

/** Superadmin only: delete a Bouncer organization as the app itself. */
export async function deleteBouncerOrgAsApp(
  env: Env,
  origin: string,
  orgId: string,
): Promise<{ deleted: true; id: string }> {
  await bouncerApi(getBouncerClient(env, origin).deleteOrg(orgId));
  return { deleted: true, id: orgId };
}

/** Invite a coworker by email to the session's organization. */
export async function createBouncerOrgInvitation(
  env: Env,
  origin: string,
  session: FlamingoSession,
  input: { email: string; role: string },
): Promise<BouncerOrgInvitationItem> {
  return bouncerApi(
    getBouncerClient(env, origin).createOrgInvitation(
      requireSessionOrg(session),
      { email: input.email, role_slugs: [input.role], send_email: true },
      actingFor(session),
    ),
  );
}

/** Revoke a pending invitation to the session's organization. */
export async function revokeBouncerOrgInvitation(
  env: Env,
  origin: string,
  session: FlamingoSession,
  invitationId: string,
): Promise<{ revoked: true; id: string }> {
  return bouncerApi(
    getBouncerClient(env, origin).revokeOrgInvitation(
      requireSessionOrg(session),
      invitationId,
      actingFor(session),
    ),
  );
}

export async function listBouncerOrgs(
  env: Env,
  origin: string,
  session: FlamingoSession,
): Promise<{ orgs: BouncerOrgItem[]; error?: string }> {
  try {
    const client = getBouncerClient(env, origin);
    const entries = await client.listOrgs(actingFor(session));
    return {
      orgs: entries.map(({ organization, membership }) => ({
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        domains: organization.domains ?? [],
        auto_join_domains: Boolean(organization.auto_join_domains),
        auto_domain_org: Boolean(organization.auto_domain_org),
        roles: roleSlugs(membership),
        status: membership?.status ?? "active",
      })),
    };
  } catch (err) {
    return { orgs: [], error: errorMessage(err, "Unable to load Bouncer organizations.") };
  }
}

export async function listBouncerOrgMembers(
  env: Env,
  origin: string,
  session: Pick<FlamingoSession, "bouncerOrgId" | "temporary" | "bouncerSub">,
): Promise<{ members: BouncerOrgMemberItem[]; error?: string }> {
  if (!session.bouncerOrgId) return { members: [] };
  try {
    const client = getBouncerClient(env, origin);
    const members = await client.listOrgMembers(session.bouncerOrgId, actingFor(session));
    return {
      members: members.map((m) => {
        const roles = roleSlugs(m);
        return {
          id: m.id,
          user_sub: m.user_sub,
          status: m.status,
          role: m.role?.slug ?? roles[0]!,
          roles,
          created_at: m.created_at,
        };
      }),
    };
  } catch (err) {
    return { members: [], error: errorMessage(err, "Unable to load organization members.") };
  }
}

export async function listBouncerOrgInvitations(
  env: Env,
  origin: string,
  session: FlamingoSession,
): Promise<{ invitations: BouncerOrgInvitationItem[]; error?: string }> {
  if (!session.bouncerOrgId) return { invitations: [] };
  try {
    const client = getBouncerClient(env, origin);
    return { invitations: await client.listOrgInvitations(session.bouncerOrgId, actingFor(session)) };
  } catch (err) {
    return {
      invitations: [],
      error: errorMessage(err, "Unable to load organization invitations."),
    };
  }
}

export interface SuperadminOrgMemberItem extends BouncerOrgMemberItem {
  flamingoUserId: string | null;
  displayName: string | null;
}

/** Superadmin only: list every member of any Bouncer org (as app), enriched with Flamingo UserDO display names. */
export async function listBouncerOrgMembersAsApp(
  env: Env,
  origin: string,
  bouncerOrgId: string,
): Promise<{ orgId: string; flamingoOrgId: string; members: SuperadminOrgMemberItem[] }> {
  const issuer = getBouncerIssuerUrl(env);
  const [flamingoOrgId, rawMembers] = await Promise.all([
    deriveOrgId(issuer, `org|${bouncerOrgId}`),
    bouncerApi(getBouncerClient(env, origin).listOrgMembers(bouncerOrgId)),
  ]);
  const members = await Promise.all(
    rawMembers.map(async (m): Promise<SuperadminOrgMemberItem> => {
      const roles = roleSlugs(m);
      let flamingoUserId: string | null = null;
      let displayName: string | null = null;
      if (m.user_sub) {
        flamingoUserId = await deriveUserId(issuer, m.user_sub);
        const profile = await env.USER_DO.getByName(doNames.user(flamingoUserId)).getUser();
        displayName = profile?.displayName ?? null;
      }
      return {
        id: m.id,
        user_sub: m.user_sub,
        flamingoUserId,
        displayName,
        status: m.status,
        role: m.role?.slug ?? roles[0]!,
        roles,
        created_at: m.created_at,
      };
    }),
  );
  return { orgId: bouncerOrgId, flamingoOrgId, members };
}

export interface TemporaryWorkspaceProvisionResult {
  accessToken: string;
  tokenType: string;
  expiresIn: number;
  expiresAt: string;
  claimUrl: string;
  orgId: string;
  bouncerOrgId: string | null;
  temporary: true;
}

/**
 * Provision a temporary ("burner") workspace via Bouncer in a single server-proxied call,
 * returning a short (12-char Crockford Base32) bearer token and short claim URL, and eagerly
 * initializing Flamingo's OrgDO / UserDO / MemberDO so the caller can immediately invoke
 * `/v1/commands/*`, `/sites/:orgId/:dbId/*`, and `/mcp` with pure `curl`.
 */
export async function provisionBouncerTemporaryAccount(
  env: Env,
  origin: string,
  request: Request,
  opts?: {
    workspaceName?: string;
    agentName?: string;
  },
): Promise<TemporaryWorkspaceProvisionResult> {
  if (env.BOUNCER_TEMPORARY_ACCOUNTS === "false") {
    throw new FlamingoError("FORBIDDEN_SCOPE", "Temporary workspaces are disabled on this Flamingo deployment.", {
      hint: "Sign in at /auth/login or use an organization OAuth token.",
    });
  }
  const resolvedOrigin = resolveAppOrigin(env, origin);
  const client = getBouncerClient(env, resolvedOrigin);
  const clientIp =
    request.headers.get("CF-Connecting-IP")?.trim() ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    undefined;
  const resource = client.privateApp ? undefined : `${resolvedOrigin}/mcp`;
  const scope = [...FLAMINGO_MCP_SCOPES, ...FLAMINGO_ADMIN_SCOPES].join(" ");

  const provisioned = await bouncerApi(
    client.provisionTemporaryAccount({
      ...(clientIp ? { clientIp } : {}),
      ...(resource ? { resource } : {}),
      scope,
      ...(opts?.workspaceName ? { workspaceName: opts.workspaceName } : {}),
      ...(opts?.agentName ? { agentName: opts.agentName } : {}),
      returnUri: `${resolvedOrigin}/`,
      tokenFormat: "short",
    }),
  );

  // Verify and eagerly sync the temporary workspace into OrgDO / UserDO / MemberDO.
  const claims = await verifyBouncerAccessToken(env, provisioned.accessToken, resource ?? resolvedOrigin);
  const synced = await syncBouncerAccessTokenToDos(env, claims, resolvedOrigin);

  return {
    accessToken: provisioned.accessToken,
    tokenType: provisioned.tokenType,
    expiresIn: provisioned.expiresIn,
    expiresAt: new Date(provisioned.temporaryExpiresAt * 1000).toISOString(),
    claimUrl: provisioned.claimUrl,
    orgId: synced.orgId,
    bouncerOrgId: provisioned.orgId ?? null,
    temporary: true,
  };
}
