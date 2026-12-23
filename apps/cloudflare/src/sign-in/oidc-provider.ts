import { errors as joseErrors, jwtVerify } from "jose";
import {
  doNames,
  FLAMINGO_ADMIN_SCOPES,
  FLAMINGO_MCP_SCOPES,
  FlamingoError,
  isValidSlug,
  normalizeScopes,
} from "@flamingo/protocol";
import { sha256Hex, timingSafeEqualStrings, toBase64Url, utf8Bytes } from "@flamingo/core";
import { decodeJwtPayloadUnsafe, isAccessTokenJwt, isJwtFromIssuer } from "../auth/tokens.ts";
import { resolveAppOrigin } from "../bouncer/client.ts";
import type { BrowserSession, FlamingoSession } from "../bouncer/types.ts";
import type { Env } from "../env.ts";
import { htmlPage } from "../html-page.ts";
import { deriveOrgId, deriveUserId } from "../identity-ids.ts";
import { resolveSessionCookieDomain } from "../lib/site-url.ts";
import { sealJson, unsealJson } from "../sealed.ts";
import { escapeHtml } from "../sites/pages/shared.ts";
import {
  extractSignInEnvOverrides,
  readAccessTokenClientId,
  readRolesClaim,
  readStringClaim,
  type OidcProviderConfig,
  type OidcTokenClaimMap,
} from "./oidc-config.ts";
import { getOidcDiscovery, getOidcJwks } from "./oidc-discovery.ts";
import { sealOidcRefreshToken } from "./oidc-refresh.ts";
import { provisionOidcIdentity } from "./provision.ts";
import {
  SignInSessionError,
  type ReadSessionOptions,
  type SignInCapabilities,
  type SignInProvider,
  type VerifiedIdentity,
  type VerifyAccessTokenOptions,
} from "./types.ts";

const KNOWN_SCOPE_SET = new Set<string>([...FLAMINGO_MCP_SCOPES, ...FLAMINGO_ADMIN_SCOPES]);
const TX_TTL_MS = 10 * 60 * 1000;
const REFRESH_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_SESSION_TTL_MS = 60 * 60 * 1000;
const MAX_COOKIE_AGE_WITH_REFRESH_SEC = 30 * 24 * 60 * 60;
const TOKEN_REQUEST_TIMEOUT_MS = 10_000;

interface OidcTransaction {
  state: string;
  nonce: string;
  codeVerifier: string;
  returnTo: string;
  createdAt: number;
}

interface SealedOidcSession {
  v: 1;
  sessionId: string;
  sub: string;
  providerOrgId: string | null;
  orgName: string | null;
  orgSlug: string | null;
  name: string | null;
  username: string | null;
  email: string | null;
  roles: string[];
  expiresAt: number;
  /** Shared UserDO-owned refresh grant ID (coordinates concurrent browser & device renewals). */
  grantId?: string;
  /** Last observed grant rotation version in UserDO. */
  grantVersion?: number;
  /** Legacy inline refresh token (for sessions issued before UserDO grant coordination). */
  refreshToken?: string;
}

type SealedDeviceGrant =
  | {
      v: 2;
      kind: "ref";
      issuer: string;
      userId: string;
      grantId: string;
      sub: string;
      providerOrgId: string | null;
    }
  | {
      v: 1;
      issuer: string;
      sub: string;
      providerOrgId: string | null;
      refreshToken: string;
    };

function jwtAudienceMatches(audClaim: unknown, allowed: readonly string[]): boolean {
  if (allowed.length === 0) return false;
  if (typeof audClaim === "string") return allowed.includes(audClaim);
  if (Array.isArray(audClaim)) {
    return audClaim.some((entry) => typeof entry === "string" && allowed.includes(entry));
  }
  return false;
}

interface TokenEndpointResponse {
  access_token?: string;
  id_token?: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
}

const OIDC_CAPABILITIES: SignInCapabilities = {
  manageOrgs: false,
  manageClients: false,
  temporaryAccounts: false,
  impersonation: false,
};

function randomBase64Url(bytes = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function pkceChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8Bytes(verifier));
  return toBase64Url(new Uint8Array(digest));
}

function cookieNames(origin: string, cookieDomain: string | null): { session: string; tx: string; secure: boolean } {
  const secure = origin.startsWith("https://");
  const useHostPrefix = secure && !cookieDomain;
  return {
    session: useHostPrefix ? "__Host-flamingo_session" : "flamingo_session",
    tx: useHostPrefix ? "__Host-flamingo_oidc_tx" : "flamingo_oidc_tx",
    secure,
  };
}

function readCookie(request: Request, names: readonly string[]): string | null {
  const header = request.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    if (!names.includes(key)) continue;
    const value = part.slice(eq + 1).trim();
    if (value) return value;
  }
  return null;
}

function formatCookie(
  name: string,
  value: string,
  opts: { maxAge: number; secure: boolean; domain: string | null },
): string {
  const parts = [`${name}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${Math.max(0, Math.floor(opts.maxAge))}`];
  if (opts.secure) parts.push("Secure");
  if (opts.domain && !name.startsWith("__Host-")) parts.push(`Domain=${opts.domain}`);
  return parts.join("; ");
}

function sanitizeReturnTo(raw: string | null, env: Env, primaryOrigin: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return "/console";
  if (trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.startsWith("/\\")) {
    const pathname = trimmed.split(/[?#]/, 1)[0] ?? "";
    if (pathname === "/auth/login" || pathname === "/auth/callback" || pathname === "/auth/logout") {
      return "/console";
    }
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    const primaryUrl = new URL(primaryOrigin);
    if (parsed.origin === primaryUrl.origin) {
      return sanitizeReturnTo(`${parsed.pathname}${parsed.search}${parsed.hash}`, env, primaryOrigin);
    }
    const primaryCookieDomain = resolveSessionCookieDomain(env, primaryUrl);
    if (primaryCookieDomain && resolveSessionCookieDomain(env, parsed) === primaryCookieDomain) {
      return parsed.toString();
    }
  } catch {
    // Ignore malformed return_to values.
  }
  return "/console";
}

function signInErrorPage(
  providerName: string,
  status: number,
  heading: string,
  message: string,
  returnTo: string,
  extraCookies: string[] = [],
): Response {
  const retryHref = `/auth/login?prompt=login&return_to=${encodeURIComponent(returnTo)}`;
  const res = htmlPage({
    title: `${heading} — Flamingo`,
    status,
    body: [
      `<h1>${escapeHtml(heading)}</h1>`,
      `<p>${escapeHtml(message)}</p>`,
      `<p><a href="${escapeHtml(retryHref)}">Try signing in with ${escapeHtml(providerName)} again</a> &middot; <a href="/">Back to Home</a></p>`,
    ].join("\n"),
  });
  if (extraCookies.length === 0) return res;
  const out = new Response(res.body, res);
  for (const cookie of extraCookies) out.headers.append("Set-Cookie", cookie);
  return out;
}

function normalizeClaimOrgSlug(raw: string | null): string | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  return isValidSlug(lower) ? lower : null;
}

function extractRoles(
  claims: Record<string, unknown>,
  map: OidcTokenClaimMap,
  providerOrgId: string | null,
  defaultRoles: string[],
): string[] {
  const rawRoles = readRolesClaim(claims, map.roles);
  const base = rawRoles.length > 0 ? rawRoles : defaultRoles;
  return providerOrgId
    ? [...new Set(["member", ...base])]
    : [...new Set(["admin", "member", ...base])];
}

function resolveMcpScopesFromOidcClaims(
  claims: Record<string, unknown>,
  roles: string[],
  providerOrgId: string | null,
): string[] {
  const scopeTokens =
    typeof claims.scope === "string"
      ? claims.scope.split(/\s+/).filter(Boolean)
      : Array.isArray(claims.scp)
        ? claims.scp.filter((s): s is string => typeof s === "string" && Boolean(s.trim()))
        : [];
  const combined = normalizeScopes(scopeTokens);
  const manage = scopeTokens.includes("connections:manage");
  if (combined.includes("*")) return manage ? ["*", "connections:manage"] : ["*"];

  const flamingoScopes = combined.filter((s) => KNOWN_SCOPE_SET.has(s));
  if (manage) flamingoScopes.push("connections:manage");
  if (flamingoScopes.length > 0) return flamingoScopes;

  const isOrgAdmin = !providerOrgId || roles.includes("admin");
  return isOrgAdmin ? [...FLAMINGO_MCP_SCOPES, ...FLAMINGO_ADMIN_SCOPES] : [...FLAMINGO_MCP_SCOPES];
}

function computeExpiryMs(claims: Record<string, unknown>, expiresInSec?: number): number {
  const now = Date.now();
  if (typeof claims.exp === "number" && Number.isFinite(claims.exp) && claims.exp > 0) {
    return claims.exp * 1000;
  }
  if (typeof expiresInSec === "number" && Number.isFinite(expiresInSec) && expiresInSec > 0) {
    return now + expiresInSec * 1000;
  }
  return now + DEFAULT_SESSION_TTL_MS;
}

function mapSessionFromPayload(
  issuer: string,
  payload: SealedOidcSession,
): Promise<FlamingoSession> {
  return buildFlamingoSession(issuer, {
    sub: payload.sub,
    providerOrgId: payload.providerOrgId,
    orgName: payload.orgName,
    orgSlug: payload.orgSlug,
    name: payload.name,
    username: payload.username,
    roles: payload.roles,
    sessionId: payload.sessionId,
  });
}

async function buildFlamingoSession(
  issuer: string,
  input: {
    sub: string;
    providerOrgId: string | null;
    orgName: string | null;
    orgSlug: string | null;
    name: string | null;
    username: string | null;
    roles: string[];
    sessionId: string | null;
  },
): Promise<FlamingoSession> {
  const [userId, orgId] = await Promise.all([
    deriveUserId(issuer, input.sub),
    deriveOrgId(issuer, input.providerOrgId ? `org|${input.providerOrgId}` : `personal|${input.sub}`),
  ]);
  return {
    userId,
    orgId,
    issuer,
    bouncerSub: input.sub,
    name: input.name,
    username: input.username,
    roles: input.roles,
    permissions: [],
    bouncerOrgId: input.providerOrgId,
    orgName: input.orgName,
    orgSlug: input.orgSlug,
    appAdmin: false,
    sessionId: input.sessionId,
    impersonating: null,
    temporary: false,
    temporaryExpiresAt: null,
  };
}

export class OidcSignInProvider implements SignInProvider {
  readonly id = "oidc" as const;
  readonly name: string;
  readonly issuer: string;
  readonly configured: boolean;
  readonly capabilities: SignInCapabilities = OIDC_CAPABILITIES;

  constructor(private readonly config: OidcProviderConfig) {
    this.name = config.name;
    this.issuer = config.issuer;
    this.configured = Boolean(config.issuer && config.clientId);
  }

  hasSessionCookie(request: Request): boolean {
    const cookieHeader = request.headers.get("Cookie");
    return Boolean(cookieHeader && cookieHeader.includes("flamingo_session="));
  }

  async handleRequest(request: Request, env: Env): Promise<Response | null> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (
      pathname === "/.well-known/oauth-protected-resource" ||
      pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization",
          },
        });
      }
      if (request.method !== "GET" && request.method !== "HEAD") return null;
      const origin = resolveAppOrigin(env, request);
      const body: Record<string, unknown> = {
        resource: `${origin}/mcp`,
        authorization_servers: [this.issuer],
        bearer_methods_supported: ["header"],
        scopes_supported: this.config.mcpScopes,
      };
      if (this.config.cliClientId) {
        body.flamingo_client_id = this.config.cliClientId;
      }
      return Response.json(body, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "public, max-age=300",
        },
      });
    }

    if (!this.configured) return null;

    if (pathname === "/auth/login" && request.method === "GET") {
      return this.handleLogin(request, env, url);
    }
    if (pathname === "/auth/callback" && request.method === "GET") {
      return this.handleCallback(request, env, url);
    }
    if (pathname === "/auth/logout" && (request.method === "GET" || request.method === "POST")) {
      return this.handleLogout(request, env, url);
    }
    if (pathname === "/auth/session" && request.method === "GET") {
      return this.handleSession(request, env);
    }
    if (pathname === "/auth/switch-org" && request.method === "POST") {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Organization switching is managed by ${this.name} and is not available inside Flamingo.`,
        { hint: `Sign out and sign in again with ${this.name} to change organizations.` },
      );
    }
    return null;
  }

  private async handleLogin(request: Request, env: Env, url: URL): Promise<Response> {
    const origin = resolveAppOrigin(env, request);
    const cookieDomain = resolveSessionCookieDomain(env, new URL(origin));
    const cookies = cookieNames(origin, cookieDomain);
    const returnTo = sanitizeReturnTo(url.searchParams.get("return_to"), env, origin);

    let discovery;
    try {
      discovery = await getOidcDiscovery(this.issuer);
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Could not reach ${this.name}.`;
      return signInErrorPage(this.name, 503, "Sign-in unavailable", msg, returnTo);
    }

    const state = randomBase64Url(24);
    const nonce = randomBase64Url(24);
    const codeVerifier = randomBase64Url(32);
    const codeChallenge = await pkceChallengeS256(codeVerifier);

    const tx: OidcTransaction = {
      state,
      nonce,
      codeVerifier,
      returnTo,
      createdAt: Date.now(),
    };
    const sealedTx = await sealJson(env, "oidc-tx", tx);

    const authorizeUrl = new URL(discovery.authorizationEndpoint);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", this.config.clientId);
    authorizeUrl.searchParams.set("redirect_uri", `${origin}/auth/callback`);
    authorizeUrl.searchParams.set("scope", this.config.scopes.join(" "));
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("nonce", nonce);
    authorizeUrl.searchParams.set("code_challenge", codeChallenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");

    const prompt = url.searchParams.get("prompt")?.trim();
    if (prompt) authorizeUrl.searchParams.set("prompt", prompt);

    const headers = new Headers({
      Location: authorizeUrl.toString(),
      "Cache-Control": "no-store",
    });
    headers.append(
      "Set-Cookie",
      formatCookie(cookies.tx, sealedTx, { maxAge: 600, secure: cookies.secure, domain: cookieDomain }),
    );
    return new Response(null, { status: 302, headers });
  }

  private async handleCallback(request: Request, env: Env, url: URL): Promise<Response> {
    const origin = resolveAppOrigin(env, request);
    const cookieDomain = resolveSessionCookieDomain(env, new URL(origin));
    const cookies = cookieNames(origin, cookieDomain);
    const clearTx = formatCookie(cookies.tx, "", { maxAge: 0, secure: cookies.secure, domain: cookieDomain });

    const rawTx = readCookie(request, [cookies.tx, "__Host-flamingo_oidc_tx", "flamingo_oidc_tx"]);
    const tx = rawTx ? await unsealJson<OidcTransaction>(env, "oidc-tx", rawTx) : null;
    const returnTo = tx ? sanitizeReturnTo(tx.returnTo, env, origin) : "/console";

    const providerError = url.searchParams.get("error")?.trim();
    if (providerError) {
      const desc = url.searchParams.get("error_description")?.trim() || providerError;
      return signInErrorPage(
        this.name,
        400,
        "Sign-in failed",
        `${this.name} declined sign-in: ${desc}`,
        returnTo,
        [clearTx],
      );
    }

    const code = url.searchParams.get("code")?.trim();
    const state = url.searchParams.get("state")?.trim();
    if (
      !tx ||
      !code ||
      !state ||
      Date.now() - tx.createdAt > TX_TTL_MS ||
      !(await timingSafeEqualStrings(tx.state, state))
    ) {
      return signInErrorPage(
        this.name,
        400,
        "Sign-in expired",
        "Your sign-in session expired or did not match this request. Please try again.",
        returnTo,
        [clearTx],
      );
    }

    let tokenRes: TokenEndpointResponse;
    try {
      const discovery = await getOidcDiscovery(this.issuer);
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: `${origin}/auth/callback`,
        client_id: this.config.clientId,
        code_verifier: tx.codeVerifier,
      });
      if (this.config.clientSecret) {
        body.set("client_secret", this.config.clientSecret);
      }
      const res = await fetch(discovery.tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body,
        signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
      });
      const json = (await res.json().catch(() => null)) as (TokenEndpointResponse & {
        error?: string;
        error_description?: string;
      }) | null;
      if (!res.ok || !json?.id_token) {
        const msg = json?.error_description ?? json?.error ?? `Token exchange failed (HTTP ${res.status}).`;
        return signInErrorPage(this.name, 400, "Sign-in failed", msg, returnTo, [clearTx]);
      }
      tokenRes = json;
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Could not complete sign-in with ${this.name}.`;
      return signInErrorPage(this.name, 503, "Sign-in unavailable", msg, returnTo, [clearTx]);
    }

    let claims: Record<string, unknown>;
    try {
      claims = await this.verifyIdTokenJwt(tokenRes.id_token!, [this.config.clientId]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "ID token verification failed.";
      return signInErrorPage(this.name, 400, "Sign-in failed", msg, returnTo, [clearTx]);
    }

    const tokenNonce = typeof claims.nonce === "string" ? claims.nonce : "";
    if (!tokenNonce || !(await timingSafeEqualStrings(tx.nonce, tokenNonce))) {
      return signInErrorPage(
        this.name,
        400,
        "Sign-in failed",
        "ID token nonce did not match this sign-in request.",
        returnTo,
        [clearTx],
      );
    }

    const extracted = this.extractIdentityFields(claims, this.config.claims.idToken);
    if (!extracted.sub) {
      return signInErrorPage(this.name, 400, "Sign-in failed", "ID token is missing the subject claim.", returnTo, [clearTx]);
    }

    if (!this.isOrgAllowed(extracted.providerOrgId)) {
      return signInErrorPage(
        this.name,
        403,
        "Access not allowed",
        `Your ${this.name} organization is not authorized to use this Flamingo deployment.`,
        returnTo,
        [clearTx],
      );
    }

    const expiresAt = computeExpiryMs(claims, tokenRes.expires_in);
    const sessionPayload: SealedOidcSession = {
      v: 1,
      sessionId: crypto.randomUUID(),
      sub: extracted.sub,
      providerOrgId: extracted.providerOrgId,
      orgName: extracted.orgName,
      orgSlug: extracted.orgSlug,
      name: extracted.name,
      username: extracted.username,
      email: extracted.email,
      roles: extracted.roles,
      expiresAt,
    };

    const session = await mapSessionFromPayload(this.issuer, sessionPayload);
    await provisionOidcIdentity(env, session, { appOrigin: origin, email: sessionPayload.email });

    if (tokenRes.refresh_token) {
      const grantId = `og_${randomBase64Url(16)}`;
      const sealedRefreshToken = await sealOidcRefreshToken(env, tokenRes.refresh_token);
      const stored = await env.USER_DO.getByName(doNames.user(session.userId)).putOidcGrant({
        grantId,
        issuer: this.issuer,
        sub: extracted.sub,
        providerOrgId: extracted.providerOrgId,
        sealedRefreshToken,
        snapshot: {
          providerOrgId: extracted.providerOrgId,
          orgName: extracted.orgName,
          orgSlug: extracted.orgSlug,
          name: extracted.name,
          username: extracted.username,
          email: extracted.email,
          roles: extracted.roles,
          expiresAt,
        },
      });
      sessionPayload.grantId = grantId;
      sessionPayload.grantVersion = stored.version;
    }

    const sealedSession = await sealJson(env, "oidc-session", sessionPayload);
    const maxAge = sessionPayload.grantId
      ? MAX_COOKIE_AGE_WITH_REFRESH_SEC
      : Math.max(60, Math.floor((sessionPayload.expiresAt - Date.now()) / 1000));

    const headers = new Headers({
      Location: returnTo,
      "Cache-Control": "no-store",
    });
    headers.append(
      "Set-Cookie",
      formatCookie(cookies.session, sealedSession, { maxAge, secure: cookies.secure, domain: cookieDomain }),
    );
    headers.append("Set-Cookie", clearTx);
    return new Response(null, { status: 302, headers });
  }

  private handleLogout(request: Request, env: Env, url: URL): Response {
    const origin = resolveAppOrigin(env, request);
    const cookieDomain = resolveSessionCookieDomain(env, new URL(origin));
    const cookies = cookieNames(origin, cookieDomain);
    const clearSession = formatCookie(cookies.session, "", { maxAge: 0, secure: cookies.secure, domain: cookieDomain });
    const headers = new Headers({ "Cache-Control": "no-store" });
    headers.append("Set-Cookie", clearSession);

    if (request.method === "POST" && request.headers.get("Accept")?.includes("application/json")) {
      return Response.json({ ok: true }, { headers });
    }
    const returnTo = url.searchParams.get("return_to");
    const destination = returnTo ? sanitizeReturnTo(returnTo, env, origin) : "/";
    headers.set("Location", destination);
    return new Response(null, { status: 302, headers });
  }

  private async handleSession(request: Request, env: Env): Promise<Response> {
    const headers = new Headers({ "Cache-Control": "no-store" });
    const { session, setCookie } = await this.readSession(request, env, { refresh: true });
    for (const cookie of setCookie) headers.append("Set-Cookie", cookie);
    if (!session) {
      return Response.json({ authenticated: false, user: null }, { headers });
    }
    return Response.json(
      {
        authenticated: true,
        user: {
          sub: session.bouncerSub,
          name: session.name,
          username: session.username,
          org_id: session.bouncerOrgId,
          org_name: session.orgName,
          roles: session.roles,
        },
        sessionId: session.sessionId,
      },
      { headers },
    );
  }

  async readSession(
    request: Request,
    env: Env,
    options: ReadSessionOptions,
  ): Promise<BrowserSession> {
    if (env.EMULATOR?.readSession) {
      return env.EMULATOR.readSession(request);
    }
    if (!this.configured) {
      return { session: null, setCookie: [], sessionMismatch: false, impersonationEnded: false };
    }

    const origin = resolveAppOrigin(env, request);
    const cookieDomain = resolveSessionCookieDomain(env, new URL(origin));
    const cookies = cookieNames(origin, cookieDomain);
    const rawCookie = readCookie(request, [cookies.session, "__Host-flamingo_session", "flamingo_session"]);
    if (!rawCookie) {
      return { session: null, setCookie: [], sessionMismatch: false, impersonationEnded: false };
    }

    const clearSession = formatCookie(cookies.session, "", { maxAge: 0, secure: cookies.secure, domain: cookieDomain });
    let payload = await unsealJson<SealedOidcSession>(env, "oidc-session", rawCookie);
    if (!payload || payload.v !== 1 || !payload.sub) {
      return {
        session: null,
        setCookie: options.refresh ? [clearSession] : [],
        sessionMismatch: false,
        impersonationEnded: false,
      };
    }

    if (options.expectSessionId && payload.sessionId !== options.expectSessionId) {
      return { session: null, setCookie: [], sessionMismatch: true, impersonationEnded: false };
    }

    if (!this.isOrgAllowed(payload.providerOrgId)) {
      return {
        session: null,
        setCookie: options.refresh ? [clearSession] : [],
        sessionMismatch: false,
        impersonationEnded: false,
      };
    }

    const setCookie: string[] = [];
    const now = Date.now();
    const needsRefresh = now >= payload.expiresAt - REFRESH_WINDOW_MS;
    const isExpired = now >= payload.expiresAt;

    if (needsRefresh && options.refresh && (payload.grantId || payload.refreshToken)) {
      const refreshed = payload.grantId
        ? await this.refreshSharedGrantSession(payload, env)
        : await this.refreshBrowserSession(payload);
      if (refreshed.status === "revoked") {
        return { session: null, setCookie: [clearSession], sessionMismatch: false, impersonationEnded: false };
      }
      if (refreshed.status === "ok") {
        payload = refreshed.payload;
        if (!this.isOrgAllowed(payload.providerOrgId)) {
          return { session: null, setCookie: [clearSession], sessionMismatch: false, impersonationEnded: false };
        }
        const sealed = await sealJson(env, "oidc-session", payload);
        const maxAge =
          payload.grantId || payload.refreshToken
            ? MAX_COOKIE_AGE_WITH_REFRESH_SEC
            : Math.max(60, Math.floor((payload.expiresAt - Date.now()) / 1000));
        setCookie.push(formatCookie(cookies.session, sealed, { maxAge, secure: cookies.secure, domain: cookieDomain }));
      } else if (isExpired) {
        // Provider unreachable and session already expired: treat as signed out without deleting the cookie.
        return { session: null, setCookie: [], sessionMismatch: false, impersonationEnded: false };
      }
    } else if (isExpired) {
      return {
        session: null,
        setCookie: options.refresh ? [clearSession] : [],
        sessionMismatch: false,
        impersonationEnded: false,
      };
    }

    try {
      const session = await mapSessionFromPayload(this.issuer, payload);
      await provisionOidcIdentity(env, session, { appOrigin: origin, email: payload.email });
      return { session, setCookie, sessionMismatch: false, impersonationEnded: false };
    } catch (err) {
      if (setCookie.length > 0) {
        throw new SignInSessionError(err, setCookie);
      }
      throw err;
    }
  }

  private async refreshSharedGrantSession(
    current: SealedOidcSession,
    env: Env,
  ): Promise<
    | { status: "ok"; payload: SealedOidcSession }
    | { status: "revoked" }
    | { status: "unreachable" }
  > {
    if (!current.grantId) return { status: "revoked" };
    const userId = await deriveUserId(this.issuer, current.sub);
    const result = await env.USER_DO.getByName(doNames.user(userId)).refreshOidcGrant(current.grantId, {
      expectedVersion: current.grantVersion,
      force: false,
      refreshWindowMs: REFRESH_WINDOW_MS,
      envOverrides: extractSignInEnvOverrides(env),
    });
    if (result.status === "revoked") return { status: "revoked" };
    if (result.status === "unreachable") return { status: "unreachable" };
    return {
      status: "ok",
      payload: {
        ...current,
        providerOrgId: result.snapshot.providerOrgId,
        orgName: result.snapshot.orgName,
        orgSlug: result.snapshot.orgSlug,
        name: result.snapshot.name,
        username: result.snapshot.username,
        email: result.snapshot.email,
        roles: result.snapshot.roles,
        expiresAt: result.snapshot.expiresAt,
        grantVersion: result.version,
      },
    };
  }

  private async refreshBrowserSession(
    current: SealedOidcSession,
  ): Promise<
    | { status: "ok"; payload: SealedOidcSession }
    | { status: "revoked" }
    | { status: "unreachable" }
  > {
    if (!current.refreshToken) return { status: "revoked" };
    let response: Response;
    try {
      const discovery = await getOidcDiscovery(this.issuer);
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: current.refreshToken,
        client_id: this.config.clientId,
      });
      if (this.config.clientSecret) {
        body.set("client_secret", this.config.clientSecret);
      }
      response = await fetch(discovery.tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body,
        signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
      });
    } catch {
      return { status: "unreachable" };
    }

    if (response.status >= 500 || response.status === 429) {
      return { status: "unreachable" };
    }
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      return { status: "revoked" };
    }
    if (!response.ok) {
      return { status: "unreachable" };
    }

    const tokenRes = (await response.json().catch(() => null)) as TokenEndpointResponse | null;
    if (!tokenRes) return { status: "unreachable" };

    let next: SealedOidcSession = {
      ...current,
      expiresAt: computeExpiryMs({}, tokenRes.expires_in),
      refreshToken: tokenRes.refresh_token ?? current.refreshToken,
    };

    if (tokenRes.id_token) {
      try {
        const claims = await this.verifyIdTokenJwt(tokenRes.id_token, [this.config.clientId]);
        const extracted = this.extractIdentityFields(claims, this.config.claims.idToken);
        if (!extracted.sub || extracted.sub !== current.sub) {
          return { status: "revoked" };
        }
        next = {
          ...next,
          providerOrgId: extracted.providerOrgId ?? current.providerOrgId,
          orgName: extracted.orgName ?? current.orgName,
          orgSlug: extracted.orgSlug ?? current.orgSlug,
          name: extracted.name ?? current.name,
          username: extracted.username ?? current.username,
          email: extracted.email ?? current.email,
          roles: extracted.roles,
          expiresAt: computeExpiryMs(claims, tokenRes.expires_in),
        };
      } catch {
        return { status: "revoked" };
      }
    }

    return { status: "ok", payload: next };
  }

  async verifyAccessToken(
    token: string,
    resource: string,
    env: Env,
    options?: VerifyAccessTokenOptions,
  ): Promise<VerifiedIdentity | null> {
    if (!this.issuer) return null;
    if (token.split(".").length !== 3 || !isJwtFromIssuer(token, this.issuer)) {
      return null;
    }

    const origin =
      options?.origin?.trim().replace(/\/+$/, "") ||
      (resource ? new URL(resource).origin : env.PUBLIC_ORIGIN?.trim().replace(/\/+$/, "") ?? "");
    const expectedResource = resource || (origin ? `${origin}/mcp` : "");
    if (!expectedResource) {
      throw new FlamingoError("UNAUTHENTICATED", "Expected resource URI is required to verify access token.");
    }

    const expectedAudiences =
      !options?.requireOAuthOnly && !resource && origin && expectedResource !== origin
        ? [expectedResource, origin]
        : expectedResource;

    // If this JWT is not explicitly typed `at+jwt` and its `aud` targets a configured client ID
    // (rather than the expected MCP resource or origin), let resolveAuthContext fall through to
    // `verifyIdToken` (or reject cleanly on `/mcp` where `requireOAuthOnly` is true).
    if (!isAccessTokenJwt(token)) {
      const unverifiedPayload = decodeJwtPayloadUnsafe(token);
      const clientAudiences = [this.config.clientId, this.config.cliClientId].filter(
        (v): v is string => Boolean(v),
      );
      const accessAudiences = Array.isArray(expectedAudiences) ? expectedAudiences : [expectedAudiences];
      if (
        unverifiedPayload &&
        jwtAudienceMatches(unverifiedPayload.aud, clientAudiences) &&
        !jwtAudienceMatches(unverifiedPayload.aud, accessAudiences)
      ) {
        return null;
      }
    }

    const claims = await this.verifyJwt(token, expectedAudiences, "access token");

    if (this.config.mcpClientIds !== "*") {
      const clientId = readAccessTokenClientId(claims, this.config.claims.accessToken);
      if (!clientId || !this.config.mcpClientIds.has(clientId)) {
        throw new FlamingoError("UNAUTHENTICATED", "Access token client is not allowed on this Flamingo deployment.", {
          hint: "Configure OIDC_MCP_CLIENT_IDS to include this client ID (or '*' for any client issued by the provider).",
        });
      }
    }

    const extracted = this.extractIdentityFields(claims, this.config.claims.accessToken);
    if (!extracted.sub) {
      throw new FlamingoError("UNAUTHENTICATED", "Access token is missing the subject claim.");
    }
    if (!this.isOrgAllowed(extracted.providerOrgId)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Your ${this.name} organization is not authorized to access this Flamingo deployment.`,
      );
    }

    const session = await buildFlamingoSession(this.issuer, {
      sub: extracted.sub,
      providerOrgId: extracted.providerOrgId,
      orgName: extracted.orgName,
      orgSlug: extracted.orgSlug,
      name: extracted.name,
      username: extracted.username,
      roles: extracted.roles,
      sessionId: null,
    });
    await provisionOidcIdentity(env, session, { appOrigin: origin || undefined, email: extracted.email });

    const scopes = resolveMcpScopesFromOidcClaims(claims, extracted.roles, extracted.providerOrgId);
    return {
      orgId: session.orgId,
      principalId: session.userId,
      principalType: "user",
      issuer: this.issuer,
      scopes,
      roles: extracted.roles,
      claims,
    };
  }

  async verifyIdToken(token: string, origin: string, env: Env): Promise<VerifiedIdentity | null> {
    if (!this.configured) return null;
    if (token.split(".").length !== 3 || !isJwtFromIssuer(token, this.issuer) || isAccessTokenJwt(token)) {
      return null;
    }

    const audiences = [this.config.clientId, this.config.cliClientId].filter((v): v is string => Boolean(v));
    const claims = await this.verifyIdTokenJwt(token, audiences);
    const extracted = this.extractIdentityFields(claims, this.config.claims.idToken);
    if (!extracted.sub) {
      throw new FlamingoError("UNAUTHENTICATED", "ID token is missing the subject claim.");
    }
    if (!this.isOrgAllowed(extracted.providerOrgId)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Your ${this.name} organization is not authorized to access this Flamingo deployment.`,
      );
    }

    const session = await buildFlamingoSession(this.issuer, {
      sub: extracted.sub,
      providerOrgId: extracted.providerOrgId,
      orgName: extracted.orgName,
      orgSlug: extracted.orgSlug,
      name: extracted.name,
      username: extracted.username,
      roles: extracted.roles,
      sessionId: null,
    });
    await provisionOidcIdentity(env, session, { appOrigin: origin, email: extracted.email });

    return {
      orgId: session.orgId,
      principalId: session.userId,
      principalType: "user",
      issuer: this.issuer,
      scopes: ["*"],
      roles: extracted.roles,
      claims,
    };
  }

  async extractDeviceLoginGrant(request: Request, env: Env): Promise<string | null> {
    if (!this.configured) return null;
    const origin = resolveAppOrigin(env, request);
    const cookieDomain = resolveSessionCookieDomain(env, new URL(origin));
    const cookies = cookieNames(origin, cookieDomain);
    const rawCookie = readCookie(request, [cookies.session, "__Host-flamingo_session", "flamingo_session"]);
    if (!rawCookie) return null;
    const payload = await unsealJson<SealedOidcSession>(env, "oidc-session", rawCookie);
    if (!payload || payload.v !== 1) return null;
    if (payload.grantId) {
      const userId = await deriveUserId(this.issuer, payload.sub);
      const grant: SealedDeviceGrant = {
        v: 2,
        kind: "ref",
        issuer: this.issuer,
        userId,
        grantId: payload.grantId,
        sub: payload.sub,
        providerOrgId: payload.providerOrgId,
      };
      return sealJson(env, "device-grant", grant);
    }
    if (!payload.refreshToken) return null;
    const legacyGrant: SealedDeviceGrant = {
      v: 1,
      issuer: this.issuer,
      sub: payload.sub,
      providerOrgId: payload.providerOrgId,
      refreshToken: payload.refreshToken,
    };
    return sealJson(env, "device-grant", legacyGrant);
  }

  async revalidateGrant(sealedGrant: string, env: Env): Promise<string | null> {
    if (!this.configured) return null;
    const grant = await unsealJson<SealedDeviceGrant>(env, "device-grant", sealedGrant);
    if (!grant || grant.issuer !== this.issuer) {
      return null;
    }
    if (!this.isOrgAllowed(grant.providerOrgId)) {
      return null;
    }

    if (grant.v === 2 && grant.kind === "ref") {
      const result = await env.USER_DO.getByName(doNames.user(grant.userId)).refreshOidcGrant(grant.grantId, {
        force: true,
        refreshWindowMs: REFRESH_WINDOW_MS,
        envOverrides: extractSignInEnvOverrides(env),
      });
      if (result.status === "revoked") {
        return null;
      }
      if (result.status === "unreachable") {
        throw new FlamingoError("UPSTREAM_UNAVAILABLE", result.message, { retryable: true });
      }
      if (!this.isOrgAllowed(result.snapshot.providerOrgId)) {
        return null;
      }
      return sealedGrant;
    }

    if (grant.v !== 1 || !grant.refreshToken) {
      return null;
    }

    let response: Response;
    try {
      const discovery = await getOidcDiscovery(this.issuer);
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: grant.refreshToken,
        client_id: this.config.clientId,
      });
      if (this.config.clientSecret) {
        body.set("client_secret", this.config.clientSecret);
      }
      response = await fetch(discovery.tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body,
        signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new FlamingoError(
        "UPSTREAM_UNAVAILABLE",
        `${this.name} is temporarily unreachable; cannot verify device login.`,
        { retryable: true, cause: err },
      );
    }

    if (response.status >= 500 || response.status === 429) {
      throw new FlamingoError(
        "UPSTREAM_UNAVAILABLE",
        `${this.name} returned HTTP ${response.status} while refreshing device login.`,
        { retryable: true },
      );
    }
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      return null;
    }
    if (!response.ok) {
      throw new FlamingoError(
        "UPSTREAM_UNAVAILABLE",
        `${this.name} returned unexpected HTTP ${response.status} while refreshing device login.`,
        { retryable: true },
      );
    }

    const tokenRes = (await response.json().catch(() => null)) as TokenEndpointResponse | null;
    if (!tokenRes) {
      throw new FlamingoError(
        "UPSTREAM_UNAVAILABLE",
        `${this.name} returned a malformed token response while refreshing device login.`,
        { retryable: true },
      );
    }

    let nextOrgId = grant.providerOrgId;
    if (tokenRes.id_token) {
      try {
        const claims = await this.verifyIdTokenJwt(tokenRes.id_token, [this.config.clientId]);
        const extracted = this.extractIdentityFields(claims, this.config.claims.idToken);
        if (!extracted.sub || extracted.sub !== grant.sub) {
          return null;
        }
        nextOrgId = extracted.providerOrgId ?? grant.providerOrgId;
        if (!this.isOrgAllowed(nextOrgId)) {
          return null;
        }
      } catch {
        return null;
      }
    }

    const nextGrant: SealedDeviceGrant = {
      v: 1,
      issuer: this.issuer,
      sub: grant.sub,
      providerOrgId: nextOrgId,
      refreshToken: tokenRes.refresh_token ?? grant.refreshToken,
    };
    return sealJson(env, "device-grant", nextGrant);
  }

  async resolveOrgSlug(slug: string, _primaryOrigin: string, env: Env): Promise<string | null> {
    return env.USER_DO.getByName(doNames.orgSlug(slug)).resolveOrgSlug();
  }

  private isOrgAllowed(providerOrgId: string | null): boolean {
    if (!this.config.allowedOrgs) return true;
    return Boolean(providerOrgId && this.config.allowedOrgs.has(providerOrgId));
  }

  private extractIdentityFields(claims: Record<string, unknown>, map: OidcTokenClaimMap) {
    const sub = readStringClaim(claims, map.sub, "sub");
    const providerOrgId = readStringClaim(claims, map.orgId, "org_id");
    const orgName = readStringClaim(claims, map.orgName, "org_name");
    const orgSlug = normalizeClaimOrgSlug(readStringClaim(claims, map.orgSlug, "org_slug"));
    const username = readStringClaim(claims, map.username, "preferred_username");
    const email = readStringClaim(claims, map.email, "email");
    const name = readStringClaim(claims, map.name, "name") ?? username;
    const roles = extractRoles(claims, map, providerOrgId, this.config.defaultRoles);
    return { sub, providerOrgId, orgName, orgSlug, name, username, email, roles };
  }

  private async verifyIdTokenJwt(jwt: string, audiences: string[]): Promise<Record<string, unknown>> {
    return this.verifyJwt(jwt, audiences.length === 1 ? audiences[0]! : audiences, "ID token");
  }

  private async verifyJwt(
    jwt: string,
    audience: string | string[],
    label: string,
  ): Promise<Record<string, unknown>> {
    const discovery = await getOidcDiscovery(this.issuer);
    const jwks = getOidcJwks(discovery.jwksUri);
    try {
      const { payload } = await jwtVerify(jwt, jwks, {
        issuer: this.issuer,
        audience,
      });
      return payload as Record<string, unknown>;
    } catch (err) {
      if (err instanceof joseErrors.JWTExpired) {
        throw new FlamingoError("TOKEN_EXPIRED", `${this.name} ${label} has expired.`, { cause: err });
      }
      const msg = err instanceof Error ? err.message : "JWT verification failed";
      throw new FlamingoError("UNAUTHENTICATED", `${this.name} ${label} verification failed: ${msg}`, {
        cause: err,
      });
    }
  }
}

export { sha256Hex };
