import {
  BouncerClient,
  BouncerError,
  claimsToUser,
  DEFAULT_BOUNCER_ISSUER,
  hashAdminEmail,
  verifyIdToken,
  type BouncerAccessTokenClaims,
  type BouncerAuthResult,
  type BouncerIdTokenClaims,
  type BouncerOAuthClient,
} from "@bouncer/client";
import { doNames, FlamingoError, generateSecret } from "@flamingo/protocol";
import { sha256Hex, timingSafeEqualStrings } from "@flamingo/core";
import type { Env } from "./env.ts";
import { sealJson, unsealJson } from "./sealed.ts";
import { buildCookieHeader, clearCookieHeader, parseCookies } from "./http.ts";

export const SESSION_COOKIE_NAME = "flg_session";
export const OAUTH_TX_COOKIE_NAME = "flg_oauth_tx";

const SESSION_TTL_SEC = 30 * 24 * 60 * 60; // aligned with Bouncer rotating refresh tokens
const SESSION_REFRESH_BUFFER_MS = 60_000;

export const FLAMINGO_MCP_SCOPES = [
  "org:read",
  "tenant:read",
  "db:manage",
  "rules:read",
  "rules:write",
  "data:read",
  "data:write",
  "assets:write",
  "sessions:write",
  "billing:read",
] as const;

/** Bouncer role -> permission policy shared by `/oauth/config`, RFC 9728 metadata, and `/.well-known/bouncer.json`. */
const FLAMINGO_BOUNCER_ROLES: Record<string, string[]> = {
  admin: [...FLAMINGO_MCP_SCOPES],
  member: [...FLAMINGO_MCP_SCOPES],
};

/** Claims shared by verified Bouncer ID tokens and `at+jwt` access tokens. */
export type BouncerClaims = BouncerIdTokenClaims | BouncerAccessTokenClaims;

/**
 * A signed-in browser session. Stored server-side in the user's `UserDO`: Bouncer's ML-DSA-65
 * tokens are each larger than the 4096 bytes a browser keeps per cookie, so `flg_session` only
 * carries a sealed {@link SessionPointer}.
 */
export interface FlamingoSession {
  userId: string;
  tenantId: string;
  issuer: string;
  bouncerSub: string;
  name: string | null;
  username: string | null;
  roles: string[];
  permissions: string[];
  orgId: string | null;
  orgName: string | null;
  /** Bouncer's signed `admin_hash` claim: present only for emails listed in `BOUNCER_ADMINS`. */
  adminHash: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  expiresAt: number; // unix ms
}

/** The sealed contents of `flg_session`: where to find the {@link FlamingoSession}. */
interface SessionPointer {
  userId: string;
  sid: string;
}

/** A session read through the browser's `flg_session` cookie. */
export interface BrowserSession {
  session: FlamingoSession;
  sid: string;
}

interface OAuthTxCookie {
  state: string;
  codeVerifier: string;
  returnTo: string;
  origin: string;
  createdAt: number;
}

/* ----------------------------- Bouncer SDK client ----------------------------- */

export function getBouncerIssuerUrl(env: Env): string {
  return (env.BOUNCER_ISSUER || DEFAULT_BOUNCER_ISSUER).replace(/\/+$/, "");
}

function getBouncerAdmins(env: Env): string[] {
  return (env.BOUNCER_ADMINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const adminHashCache = new Map<string, Promise<string[]>>();

/** `hashAdminEmail(origin, email)` for every `BOUNCER_ADMINS` email: the `admin_hash` values Bouncer may sign. */
function getBouncerAdminHashes(env: Env, origin: string): Promise<string[]> {
  const admins = getBouncerAdmins(env);
  const cacheKey = JSON.stringify([origin, admins]);
  let hashes = adminHashCache.get(cacheKey);
  if (!hashes) {
    hashes = Promise.all(admins.map((email) => hashAdminEmail(origin, email)));
    adminHashCache.set(cacheKey, hashes);
  }
  return hashes;
}

/**
 * Superadmin = a Bouncer user whose verified ID or access token carries an `admin_hash` matching
 * one of the `BOUNCER_ADMINS` emails (`hashAdminEmail(origin, email)`), so the email itself never
 * leaves Bouncer.
 */
export async function isBouncerSuperadmin(
  env: Env,
  identity: { adminHash: string | null | undefined; issuer: string },
  origin: string,
): Promise<boolean> {
  if (!identity.adminHash || identity.issuer !== getBouncerIssuerUrl(env)) return false;
  for (const hash of await getBouncerAdminHashes(env, origin)) {
    if (await timingSafeEqualStrings(hash, identity.adminHash)) {
      return true;
    }
  }
  return false;
}

const clientCache = new Map<string, BouncerClient>();

/**
 * Memoized `@bouncer/client` instance for Flamingo served at `origin`, so the registered
 * `config_id` and JWKS stay cached across requests in the same isolate. The optional
 * Post-Quantum `Bouncer-PQ` origin key comes from `BOUNCER_ORIGIN_SEED` (32-byte FIPS 204
 * seed, `bqs_...`) and `BOUNCER_ORIGIN_KID` (default derived from the public key).
 */
export function getBouncerClient(env: Env, origin: string): BouncerClient {
  const issuer = getBouncerIssuerUrl(env);
  const admins = getBouncerAdmins(env);
  const orgs = env.BOUNCER_ORGS !== "false";
  const seed = env.BOUNCER_ORIGIN_SEED?.trim() || undefined;
  const kid = env.BOUNCER_ORIGIN_KID?.trim() || undefined;
  const cacheKey = JSON.stringify([issuer, origin, admins, orgs, seed ?? "", kid ?? ""]);
  let client = clientCache.get(cacheKey);
  if (!client) {
    client = new BouncerClient({
      origin,
      issuer,
      redirectUri: `${origin}/auth/callback`,
      waitlist: false,
      admins,
      orgs,
      defaultRole: "member",
      roles: FLAMINGO_BOUNCER_ROLES,
      requestName: true,
      requestUsername: true,
      offlineAccess: true,
      ...(seed ? { originKey: { seed, kid } } : {}),
    });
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
        hint: "Sign out and sign back in with Bouncer to refresh your Bouncer API access token.",
      });
    case 403:
      return new FlamingoError("FORBIDDEN_SCOPE", err.message, {
        ...options,
        hint: "Managing Bouncer OAuth clients and organizations requires app admin or org admin (org:manage) permissions.",
      });
    case 404:
      return new FlamingoError("NOT_FOUND", err.message, options);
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
export async function bouncerApi<T>(op: Promise<T>): Promise<T> {
  try {
    return await op;
  } catch (err) {
    throw toApiError(err);
  }
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

/* ----------------------------- Token verification ----------------------------- */

/** Verify a Bouncer ML-DSA-65 ID token whose audience is Flamingo's `origin`. */
export async function verifyBouncerIdToken(
  env: Env,
  idToken: string,
  origin: string,
): Promise<BouncerIdTokenClaims> {
  const client = getBouncerClient(env, origin);
  // Bind to this app's own Bouncer config: anyone can mint ID tokens for this origin under a
  // config or policy they made up, with roles and admin_hash of their choosing.
  const verify = async () =>
    verifyIdToken(idToken, {
      issuer: client.issuer,
      audience: client.clientId,
      expectedConfigId: await client.getConfigId(),
      expectedAdminHashes: await getBouncerAdminHashes(env, origin),
    });
  return bouncerAuth("Bouncer ID token", verify());
}

/**
 * Verify a Bouncer ML-DSA-65 OAuth 2.1 JWT access token (`typ: "at+jwt"`) issued for an
 * RFC 8707 `resource`. Rejects ID tokens and audience mismatches.
 */
export async function verifyBouncerAccessToken(
  env: Env,
  accessToken: string,
  expectedResource: string,
): Promise<BouncerAccessTokenClaims> {
  if (!expectedResource) {
    throw new FlamingoError("UNAUTHENTICATED", "Expected resource URI is required to verify access token.");
  }
  const origin = new URL(expectedResource).origin;
  const client = getBouncerClient(env, origin);
  const claims = await bouncerAuth(
    "Bouncer access token",
    client.verifyAccessToken(accessToken, {
      resource: expectedResource,
      expectedAdminHashes: await getBouncerAdminHashes(env, origin),
    }),
  );
  // User tokens must come from this app's own Bouncer config, which is what binds their roles,
  // permissions and admin_hash. Agent (client_credentials) tokens carry no config_id, so the
  // binding can't go in the SDK options above, which apply to both.
  if (claims.actor_type !== "agent") {
    const expectedConfigId = await client.getConfigId();
    if (claims.config_id !== expectedConfigId) {
      throw new FlamingoError(
        "UNAUTHENTICATED",
        "Bouncer access token was not issued under this app's Bouncer configuration.",
        { details: { expectedConfigId, configId: claims.config_id ?? null } },
      );
    }
  }
  return claims;
}

/* ----------------------------- Identity sync to Durable Objects ----------------------------- */

const KNOWN_SCOPE_SET = new Set<string>(FLAMINGO_MCP_SCOPES);

function resolveMcpScopesFromBouncerClaims(
  claims: BouncerAccessTokenClaims,
  actorType: "user" | "agent",
): string[] {
  const scopeTokens =
    typeof claims.scope === "string" ? claims.scope.split(/\s+/).filter(Boolean) : [];
  const combined = [...new Set([...scopeTokens, ...claimsToUser(claims).permissions])];
  if (combined.includes("*")) return ["*"];

  const flamingoScopes = combined.filter((s) => KNOWN_SCOPE_SET.has(s));
  if (flamingoScopes.length > 0) return flamingoScopes;

  // Interactive MCP clients (e.g. Claude Code) often request only `openid offline_access` by default;
  // for authenticated human users in their own/chosen org, grant standard workspace MCP scopes.
  if (actorType === "user") {
    return [...FLAMINGO_MCP_SCOPES];
  }
  return ["tenant:read", "data:read"];
}

/**
 * Sync a verified Bouncer `at+jwt` access token (either interactive `user` or `client_credentials` `agent`)
 * to Flamingo's `TenantDO`, `UserDO` (for users), and `MemberDO`.
 */
export async function syncBouncerAccessTokenToDos(
  env: Env,
  claims: BouncerAccessTokenClaims,
  explicitTenantId?: string,
): Promise<{
  principalId: string;
  principalType: "user" | "agent";
  agentKind?: "coding" | "runtime";
  tenantId: string;
  roles: string[];
  scopes: string[];
}> {
  const actorType: "user" | "agent" = claims.actor_type === "agent" ? "agent" : "user";
  const scopes = resolveMcpScopesFromBouncerClaims(claims, actorType);

  if (actorType === "user") {
    const synced = await syncBouncerIdentityToDos(env, claims, explicitTenantId);
    return {
      principalId: synced.userId,
      principalType: "user",
      tenantId: synced.tenantId,
      roles: synced.roles,
      scopes,
    };
  }

  // First-class Agent authenticated via Bouncer `client_credentials`
  const issuer = claims.iss.replace(/\/+$/, "");
  const principalId = claims.sub.startsWith("agt_")
    ? claims.sub
    : `agt_${(await sha256Hex(`${issuer}|${claims.sub}`)).slice(0, 20)}`;

  const { orgId, orgName, roles: bouncerRoles } = claimsToUser(claims);

  let tenantId = explicitTenantId;
  if (!tenantId) {
    const tenantSeed = orgId ? `${issuer}|org|${orgId}` : `${issuer}|agent|${claims.sub}`;
    tenantId = `tnt_${(await sha256Hex(tenantSeed)).slice(0, 20)}`;
  }

  const roles = [...new Set(["agent", ...bouncerRoles])];

  const tenantStub = env.ORG_DO.getByName(doNames.org(tenantId));
  await tenantStub.initTenant({
    tenantId,
    name: orgName ?? (claims.agent_name ? `${claims.agent_name} Workspace` : "Agent Workspace"),
    opsLimit: 250_000,
  });

  const memberStub = env.MEMBER_DO.getByName(doNames.member(tenantId, principalId));
  await memberStub.upsertMember({
    tenantId,
    principalId,
    principalType: "agent",
    roles,
    dbGrants: ["*"],
  });

  const agentKind: "coding" | "runtime" = claims.agent_kind === "coding" ? "coding" : "runtime";

  return {
    principalId,
    principalType: "agent",
    agentKind,
    tenantId,
    roles,
    scopes,
  };
}

/**
 * Deterministic Flamingo `userId` and `tenantId` derived from Bouncer `(issuer, sub, org_id)`.
 * Auto-provisions `UserDO`, `TenantDO`, and `MemberDO` idempotently on first sign-in.
 */
export async function syncBouncerIdentityToDos(
  env: Env,
  claims: BouncerClaims,
  explicitTenantId?: string,
): Promise<{
  userId: string;
  tenantId: string;
  roles: string[];
  permissions: string[];
  name: string | null;
  username: string | null;
  orgId: string | null;
  orgName: string | null;
}> {
  const issuer = claims.iss.replace(/\/+$/, "");
  const userHash = (await sha256Hex(`${issuer}|${claims.sub}`)).slice(0, 24);
  const userId = `usr_${userHash}`;

  const user = claimsToUser(claims);
  const orgId = user.orgId ?? null;
  const orgName = user.orgName ?? null;

  let tenantId = explicitTenantId;
  if (!tenantId) {
    const tenantSeed = orgId ? `${issuer}|org|${orgId}` : `${issuer}|personal|${claims.sub}`;
    tenantId = `tnt_${(await sha256Hex(tenantSeed)).slice(0, 20)}`;
  }

  const username = user.username ?? null;
  const displayName = user.name ?? username;
  const bouncerRoles = user.roles;
  const permissions = user.permissions;

  // In a personal tenant (no org_id), the user is always owner/admin of their own workspace.
  const tenantRoles = orgId
    ? [...new Set(["member", ...bouncerRoles])]
    : [...new Set(["admin", "member", ...bouncerRoles])];

  // 1. Ensure TenantDO exists
  const tenantStub = env.ORG_DO.getByName(doNames.org(tenantId));
  await tenantStub.initTenant({
    tenantId,
    name: orgName ?? (displayName ? `${displayName}'s Workspace` : "Personal Workspace"),
    opsLimit: 250_000,
  });

  // 2. Upsert global UserDO and link tenant
  const userStub = env.USER_DO.getByName(doNames.user(userId));
  await userStub.upsertUser({
    userId,
    issuer,
    externalSub: claims.sub,
    displayName,
  });
  await userStub.linkTenant(tenantId);

  // 3. Upsert MemberDO for (tenantId, userId)
  const memberStub = env.MEMBER_DO.getByName(doNames.member(tenantId, userId));
  await memberStub.upsertMember({
    tenantId,
    principalId: userId,
    principalType: "user",
    roles: tenantRoles,
    dbGrants: ["*"],
  });

  return {
    userId,
    tenantId,
    roles: tenantRoles,
    permissions,
    name: displayName,
    username,
    orgId,
    orgName,
  };
}

/* ----------------------------- Discovery documents ----------------------------- */

/**
 * Authoritative `/.well-known/bouncer.json` document publishing Flamingo's org/role policy
 * and optional Post-Quantum `ML-DSA-65` origin verification public key(s) for `Bouncer-PQ`.
 */
export async function buildWellKnownBouncerJson(
  env: Env,
  origin: string,
): Promise<Record<string, unknown>> {
  return getBouncerClient(env, origin).getWellKnownBouncerJson({
    requirePqAppAuth: env.BOUNCER_REQUIRE_PQ_APP_AUTH === "true",
  });
}

/**
 * Authoritative RFC 9728 Protected Resource Metadata served by Flamingo for Bouncer & MCP clients.
 * Bouncer fetches this over HTTPS to verify origin ownership and enable Org Picker (`bouncer.orgs: true`).
 */
export async function buildProtectedResourceMetadata(
  env: Env,
  origin: string,
  resourcePath = "/mcp",
): Promise<Record<string, unknown>> {
  const metadata = await getBouncerClient(env, origin).getProtectedResourceMetadata({
    resource: `${origin}${resourcePath}`,
    scopesSupported: ["openid", "offline_access", ...FLAMINGO_MCP_SCOPES],
    requirePqAppAuth: env.BOUNCER_REQUIRE_PQ_APP_AUTH === "true",
    // Serve discovery without a `/oauth/config` round-trip to Bouncer.
    includeConfigId: false,
  });
  // Bouncer mints opaque `bat_` access tokens unless the resource opts out here; Flamingo
  // verifies ML-DSA-65 at+jwt tokens offline until it moves to an SDK that introspects.
  return { ...metadata, bouncer: { ...(metadata.bouncer as Record<string, unknown>), access_token_format: "jwt" } };
}

/* ----------------------------- Sealed cookies ----------------------------- */

function userDo(env: Env, userId: string) {
  return env.USER_DO.getByName(doNames.user(userId));
}

async function sessionCookieHeader(env: Env, pointer: SessionPointer, secure: boolean): Promise<string> {
  return buildCookieHeader(SESSION_COOKIE_NAME, await sealJson(env, "cookie", pointer), {
    maxAge: SESSION_TTL_SEC,
    secure,
  });
}

/** Store a new session and return the cookie that points at it. */
async function startSession(
  env: Env,
  session: FlamingoSession,
  secure: boolean,
): Promise<{ browser: BrowserSession; cookieHeader: string }> {
  const sid = generateSecret(32);
  await userDo(env, session.userId).putSession(sid, session, SESSION_TTL_SEC * 1000);
  return {
    browser: { session, sid },
    cookieHeader: await sessionCookieHeader(env, { userId: session.userId, sid }, secure),
  };
}

/**
 * Replace `current` with `next` and re-issue the cookie (sliding its expiry). A session whose
 * user changed (a different pairwise `sub`) moves to that user's `UserDO`.
 */
async function replaceSession(
  env: Env,
  current: BrowserSession,
  next: FlamingoSession,
  secure: boolean,
): Promise<{ browser: BrowserSession; cookieHeader: string }> {
  if (next.userId !== current.session.userId) {
    const started = await startSession(env, next, secure);
    await userDo(env, current.session.userId).deleteSession(current.sid);
    return started;
  }
  await userDo(env, next.userId).putSession(current.sid, next, SESSION_TTL_SEC * 1000);
  return {
    browser: { session: next, sid: current.sid },
    cookieHeader: await sessionCookieHeader(env, { userId: next.userId, sid: current.sid }, secure),
  };
}

/** Resolve `flg_session` to its stored session, without refreshing. */
async function loadBrowserSession(request: Request, env: Env): Promise<BrowserSession | null> {
  const raw = parseCookies(request)[SESSION_COOKIE_NAME];
  if (!raw) return null;
  const pointer = await unsealJson<Partial<SessionPointer>>(env, "cookie", raw);
  if (typeof pointer?.userId !== "string" || typeof pointer.sid !== "string") return null;
  const session = await userDo(env, pointer.userId).getSession(pointer.sid);
  return session ? { session, sid: pointer.sid } : null;
}

/* ----------------------------- Browser OIDC session ----------------------------- */

/** Provision DOs for a verified Bouncer sign-in and build the browser session. */
async function sessionFromAuthResult(
  env: Env,
  result: BouncerAuthResult,
  previous?: FlamingoSession,
): Promise<FlamingoSession> {
  const synced = await syncBouncerIdentityToDos(env, result.claims);
  return {
    userId: synced.userId,
    tenantId: synced.tenantId,
    issuer: result.claims.iss,
    bouncerSub: result.claims.sub,
    name: synced.name,
    username: synced.username,
    roles: synced.roles,
    permissions: synced.permissions,
    orgId: synced.orgId,
    orgName: synced.orgName,
    adminHash: typeof result.claims.admin_hash === "string" ? result.claims.admin_hash : null,
    accessToken: result.accessToken || previous?.accessToken || null,
    refreshToken: result.refreshToken ?? previous?.refreshToken ?? null,
    expiresAt: result.claims.exp * 1000,
  };
}

function sanitizeReturnTo(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) return "/";
  return raw;
}

/**
 * Start Bouncer OIDC PKCE login (`GET /auth/login`).
 */
export async function startBouncerLogin(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const client = getBouncerClient(env, url.origin);
  const organizationId = url.searchParams.get("organization_id") ?? undefined;
  const authorization = await bouncerAuth(
    "Bouncer login",
    client.createAuthorizationUrl({
      organizationId,
      ...(url.searchParams.get("prompt") === "login" ? { prompt: "login" as const } : {}),
    }),
  );

  const txCookie = await sealJson(env, "cookie", {
    state: authorization.state,
    codeVerifier: authorization.codeVerifier,
    returnTo: sanitizeReturnTo(url.searchParams.get("return_to")),
    origin: url.origin,
    createdAt: Date.now(),
  } satisfies OAuthTxCookie);

  const headers = new Headers({ Location: authorization.url, "Cache-Control": "no-store" });
  headers.append(
    "Set-Cookie",
    buildCookieHeader(OAUTH_TX_COOKIE_NAME, txCookie, {
      maxAge: 600,
      secure: url.protocol === "https:",
    }),
  );
  return new Response(null, { status: 302, headers });
}

/**
 * Complete Bouncer OIDC PKCE callback (`GET /auth/callback`).
 */
export async function completeBouncerCallback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const secure = url.protocol === "https:";

  const errorParam = url.searchParams.get("error");
  if (errorParam) {
    const desc = url.searchParams.get("error_description") ?? errorParam;
    throw new FlamingoError("UNAUTHENTICATED", `Bouncer login failed: ${desc}`);
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) {
    throw new FlamingoError("INVALID_QUERY", "Missing 'code' or 'state' query parameter.");
  }

  const rawTx = parseCookies(request)[OAUTH_TX_COOKIE_NAME];
  if (!rawTx) {
    throw new FlamingoError("UNAUTHENTICATED", "Missing or expired login transaction cookie.");
  }
  const tx = await unsealJson<OAuthTxCookie>(env, "cookie", rawTx);
  if (!tx || tx.state !== state || Date.now() - tx.createdAt > 15 * 60_000) {
    throw new FlamingoError("UNAUTHENTICATED", "Invalid or expired OAuth state.");
  }

  const client = getBouncerClient(env, tx.origin);
  const result = await bouncerAuth(
    "Bouncer token exchange failed",
    client.exchangeCode({ code, codeVerifier: tx.codeVerifier }),
  );
  const { cookieHeader } = await startSession(env, await sessionFromAuthResult(env, result), secure);

  const headers = new Headers({
    Location: sanitizeReturnTo(tx.returnTo),
    "Cache-Control": "no-store",
  });
  headers.append("Set-Cookie", clearCookieHeader(OAUTH_TX_COOKIE_NAME, secure));
  headers.append("Set-Cookie", cookieHeader);
  return new Response(null, { status: 302, headers });
}

/**
 * Read (and transparently refresh via Bouncer if expired) the browser session.
 */
export async function readBouncerSession(
  request: Request,
  env: Env,
): Promise<(BrowserSession & { refreshedCookieHeader?: string }) | null> {
  const current = await loadBrowserSession(request, env);
  if (!current) return null;
  const { session } = current;

  const stillValid = session.expiresAt > Date.now() + SESSION_REFRESH_BUFFER_MS;
  // Still valid AND already has a Bouncer access token for the management API.
  if (stillValid && session.accessToken) {
    return current;
  }
  if (!session.refreshToken) {
    return stillValid ? current : null;
  }

  // Transparent refresh via Bouncer's rotating refresh_token
  const url = new URL(request.url);
  try {
    const client = getBouncerClient(env, url.origin);
    const result = await client.refresh({
      refreshToken: session.refreshToken,
      ...(session.orgId ? { organizationId: session.orgId } : {}),
    });
    const next = await sessionFromAuthResult(env, result, session);
    const replaced = await replaceSession(env, current, next, url.protocol === "https:");
    return { ...replaced.browser, refreshedCookieHeader: replaced.cookieHeader };
  } catch (err) {
    console.warn("Bouncer session refresh failed", err);
    return stillValid ? current : null;
  }
}

/** Switch the user's active Bouncer organization via refresh_token without re-authenticating. */
export async function switchBouncerOrgSession(
  request: Request,
  env: Env,
  current: BrowserSession,
  targetOrgId: string,
): Promise<{ session: FlamingoSession; cookieHeader: string }> {
  const { session } = current;
  if (!session.refreshToken) {
    throw new FlamingoError(
      "UNAUTHENTICATED",
      "Missing refresh token in session.",
      { hint: "Sign out and sign back in with Bouncer to switch organizations." },
    );
  }
  const url = new URL(request.url);
  const client = getBouncerClient(env, url.origin);
  const result = await bouncerAuth(
    "Failed to switch organization",
    client.refresh({ refreshToken: session.refreshToken, organizationId: targetOrgId }),
  );
  const next = await sessionFromAuthResult(env, result, session);
  const replaced = await replaceSession(env, current, next, url.protocol === "https:");
  return { session: next, cookieHeader: replaced.cookieHeader };
}

/**
 * Logout handler (`GET /auth/logout` or `POST /auth/logout`).
 * Revokes the refresh token at Bouncer (best-effort), deletes the stored session, and clears `flg_session`.
 */
export async function handleBouncerLogout(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const secure = url.protocol === "https:";
  const client = getBouncerClient(env, url.origin);
  const current = await loadBrowserSession(request, env);
  if (current) {
    await userDo(env, current.session.userId).deleteSession(current.sid);
    if (current.session.refreshToken) {
      // An unrevoked refresh token still expires on its own.
      await client.revokeToken(current.session.refreshToken).catch((err: unknown) => {
        console.warn("Bouncer refresh token revocation failed", err);
      });
    }
  }

  const clear = clearCookieHeader(SESSION_COOKIE_NAME, secure);
  if (request.method === "POST" || request.headers.get("Accept")?.includes("application/json")) {
    return Response.json(
      { loggedOut: true },
      { headers: { "Set-Cookie": clear, "Cache-Control": "no-store" } },
    );
  }
  const target =
    url.searchParams.get("global") === "1"
      ? client.createLogoutUrl({ postLogoutRedirectUri: `${url.origin}/` })
      : "/";
  return new Response(null, {
    status: 302,
    headers: {
      Location: target,
      "Set-Cookie": clear,
      "Cache-Control": "no-store",
    },
  });
}

/* ----------------------------- Static agent clients & token minting ----------------------------- */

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
  accessToken: string | null,
  orgId: string | null,
): Promise<{ clients: BouncerOAuthClient[]; error?: string }> {
  if (!accessToken) {
    return {
      clients: [],
      error: "Sign out and sign back in with Bouncer to load Bouncer OAuth clients.",
    };
  }
  try {
    const client = getBouncerClient(env, origin);
    return { clients: await client.listClients(accessToken, orgId ?? undefined) };
  } catch (err) {
    return { clients: [], error: errorMessage(err, "Unable to load Bouncer clients.") };
  }
}

/** Create a static confidential OAuth 2.1 agent client in Bouncer (with `client_credentials`). */
export async function createBouncerAgentClient(
  env: Env,
  origin: string,
  accessToken: string,
  input: {
    name: string;
    kind: "coding" | "runtime";
    scopes: string[];
    orgId: string | null;
  },
): Promise<BouncerOAuthClient> {
  const scopes =
    input.scopes.length === 0 || input.scopes.includes("*")
      ? [...FLAMINGO_MCP_SCOPES]
      : input.scopes;
  const client = getBouncerClient(env, origin);
  return bouncerApi(
    client.createClient(accessToken, {
      client_name: input.name,
      client_type: "confidential",
      token_endpoint_auth_method: "client_secret_post",
      ...(input.orgId ? { org_id: input.orgId } : {}),
      grant_types: ["client_credentials"],
      scopes,
      allowed_resources: [`${origin}/mcp`, origin],
      role: "member",
      roles: ["member"],
      permissions: scopes,
      agent_name: input.name,
      agent_kind: input.kind,
    }),
  );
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
  const resource = `${origin}/mcp`;
  const grant = await bouncerAuth(
    "Bouncer client_credentials token exchange failed",
    client.getClientCredentialsToken({
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      resource,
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
  accessToken: string,
  clientId: string,
  scope?: string,
): Promise<AgentTokenGrant & { client: BouncerOAuthClient; client_secret: string }> {
  const client = getBouncerClient(env, origin);
  const updated = await bouncerApi(
    client.updateClient(accessToken, clientId, { rotate_secret: true }),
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

/* ----------------------------- Organizations (Console view models) ----------------------------- */

export interface BouncerOrgItem {
  id: string;
  name: string;
  slug: string;
  domains: string[];
  auto_join_domains: boolean;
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

export async function listBouncerOrgs(
  env: Env,
  origin: string,
  accessToken: string | null,
): Promise<{ orgs: BouncerOrgItem[]; error?: string }> {
  if (!accessToken) return { orgs: [] };
  try {
    const client = getBouncerClient(env, origin);
    const entries = await client.listOrgs(accessToken);
    return {
      orgs: entries.map(({ organization, membership }) => ({
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        domains: organization.domains ?? [],
        auto_join_domains: Boolean(organization.auto_join_domains),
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
  accessToken: string | null,
  orgId: string | null,
): Promise<{ members: BouncerOrgMemberItem[]; error?: string }> {
  if (!accessToken || !orgId) return { members: [] };
  try {
    const client = getBouncerClient(env, origin);
    const members = await client.listOrgMembers(accessToken, orgId);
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
  accessToken: string | null,
  orgId: string | null,
): Promise<{ invitations: BouncerOrgInvitationItem[]; error?: string }> {
  if (!accessToken || !orgId) return { invitations: [] };
  try {
    const client = getBouncerClient(env, origin);
    return { invitations: await client.listOrgInvitations(accessToken, orgId) };
  } catch (err) {
    return {
      invitations: [],
      error: errorMessage(err, "Unable to load organization invitations."),
    };
  }
}
