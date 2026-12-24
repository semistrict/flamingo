import type { BrowserSession, FlamingoSession } from "../bouncer/types.ts";
import type { Env } from "../env.ts";

export type SignInProviderId = "bouncer" | "oidc" | "none";

export interface SignInCapabilities {
  manageOrgs: boolean;
  manageClients: boolean;
  temporaryAccounts: boolean;
  impersonation: boolean;
}

/** Serializable provider info sent to Console loaders and UI components. */
export interface PublicSignInInfo {
  id: SignInProviderId;
  name: string;
  issuer: string;
  configured: boolean;
  capabilities: SignInCapabilities;
}

export interface ReadSessionOptions {
  /**
   * When to renew the session with the provider, which costs the response a trip there:
   * - `true`: as soon as it is due. For whatever grants lasting access.
   * - `"if-expired"`: only once its claims ran out. For pages: they show at once, and the browser
   *   renews an aging session afterwards (`lib/session-refresh.ts`).
   * - `false`: never. Required where the response does not forward `setCookie`.
   */
  refresh: boolean | "if-expired";
  expectSessionId?: string;
}

export interface VerifyAccessTokenOptions {
  origin?: string;
  requireOAuthOnly?: boolean;
}

/** Verified identity returned by a sign-in provider's bearer token verifier. */
export interface VerifiedIdentity {
  orgId: string;
  principalId: string;
  principalType: "user" | "agent";
  issuer: string;
  scopes: string[];
  agentKind?: "coding" | "runtime";
  roles: string[];
  claims: Record<string, unknown>;
  temporary?: boolean;
  temporaryExpiresAt?: number | null;
}

export interface SignInEnvOverrides {
  SIGN_IN_PROVIDER?: string;
  OIDC_NAME?: string;
  OIDC_ISSUER?: string;
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
  OIDC_SCOPES?: string;
  OIDC_ALLOWED_ORGS?: string;
  OIDC_MCP_CLIENT_IDS?: string;
  OIDC_CLI_CLIENT_ID?: string;
  OIDC_MCP_SCOPES?: string;
  OIDC_CLAIMS?: string;
  OIDC_DEFAULT_ROLES?: string;
  SESSION_SECRET?: string;
  PUBLIC_ORIGIN?: string;
}

/**
 * Thrown by `readSession` when identity mapping or DO provisioning fails after the provider
 * already rotated or cleared the session cookie. Callers must still emit `setCookie` with
 * `Cache-Control: no-store` so single-use refresh tokens are not lost.
 */
export class SignInSessionError extends Error {
  override readonly cause: unknown;
  readonly setCookie: string[];

  constructor(cause: unknown, setCookie: string[]) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "SignInSessionError";
    this.cause = cause;
    this.setCookie = setCookie;
  }
}

/**
 * Pluggable sign-in provider contract.
 * Bouncer and the built-in generic OIDC provider both implement this interface; code outside
 * `src/bouncer/` and `src/sign-in/` must go through it instead of inspecting `BOUNCER_*` or `OIDC_*`.
 */
export interface SignInProvider {
  readonly id: SignInProviderId;
  /** Human-readable provider name shown in the UI (e.g. "Bouncer", "LangSmith"). */
  readonly name: string;
  /** Canonical issuer URL (no trailing slash), or empty string when unconfigured. */
  readonly issuer: string;
  /** Whether browser sign-in is configured and active. */
  readonly configured: boolean;
  readonly capabilities: SignInCapabilities;

  /** Fast check for whether `request` carries a session cookie belonging to this provider. */
  hasSessionCookie(request: Request): boolean;

  /** Serve `/auth/*` and `/.well-known/*` routes owned by this provider, or return `null`. */
  handleRequest(request: Request, env: Env): Promise<Response | null>;

  /** Read (and optionally refresh) the browser session, provisioning Flamingo DOs on first sight. */
  readSession(request: Request, env: Env, options: ReadSessionOptions): Promise<BrowserSession>;

  /**
   * Verify a bearer OAuth 2.1 access token belonging to this provider.
   * Returns `null` when the token is not issued by this provider (so other auth methods can run).
   */
  verifyAccessToken(
    token: string,
    resource: string,
    env: Env,
    options?: VerifyAccessTokenOptions,
  ): Promise<VerifiedIdentity | null>;

  /**
   * Verify a bearer OIDC ID token belonging to this provider (for non-`/mcp` endpoints).
   * Returns `null` when the token is not issued by this provider.
   */
  verifyIdToken?(token: string, origin: string, env: Env): Promise<VerifiedIdentity | null>;

  /**
   * Capture a sealed upstream grant (e.g. the approver's refresh token) from a browser session
   * when approving a device login, or `null` when the provider does not bind device logins.
   */
  extractDeviceLoginGrant?(request: Request, env: Env): Promise<string | null>;

  /**
   * Revalidate a device login's sealed upstream grant with the provider.
   * - Returns the next sealed grant string to persist when the person still has access.
   * - Returns `null` when the person has lost access (device login must be ended).
   * - Throws `FlamingoError("UPSTREAM_UNAVAILABLE", ...)` when the provider cannot be reached
   *   (fails the refresh without ending the device login).
   */
  revalidateGrant?(sealedGrant: string, env: Env): Promise<string | null>;

  /**
   * Resolve an organization URL slug to its Flamingo `orgId`, or `null`.
   * Providers that do not maintain an external org directory use Flamingo's own `slug:<slug>` lookup.
   */
  resolveOrgSlug?(slug: string, primaryOrigin: string, env: Env): Promise<string | null>;
}

export type { BrowserSession, FlamingoSession };
