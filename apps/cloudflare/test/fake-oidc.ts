import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { toBase64Url, utf8Bytes } from "@flamingo/core";
import { APP_ORIGIN } from "./fake-bouncer.ts";

export const OIDC_ISSUER = "https://idp.langsmith.test";
export const OIDC_CLIENT_ID = "flamingo-web-client";
export const OIDC_CLI_CLIENT_ID = "flamingo-cli-client";
export const OIDC_SESSION_COOKIE = "__Host-flamingo_session";

export function oidcSessionCookieFrom(response: Response): string | null {
  const header = response.headers
    .getSetCookie()
    .find((c) => c.startsWith(`${OIDC_SESSION_COOKIE}=`) || c.startsWith("flamingo_session="));
  return header ? header.split(";")[0]! : null;
}

interface RefreshGrantState {
  familyId: string;
  activeToken: string;
  usedTokens: Set<string>;
  revoked: boolean;
  claims: Record<string, unknown>;
}

/**
 * Stand-in for a standard OAuth 2.1 / OpenID Connect provider (like LangSmith / Auth0 / Okta)
 * with ES256 JWKS, OIDC Discovery, S256 PKCE verification, and strict rotating refresh tokens
 * (reusing any rotated refresh token immediately revokes the entire grant family).
 */
export class FakeOidcProvider {
  private keyPairPromise: Promise<{ privateKey: CryptoKey; jwk: JWK }> | null = null;
  private readonly codes = new Map<
    string,
    { codeChallenge: string; nonce: string; redirectUri: string; clientId: string }
  >();
  private readonly refreshGrantsByToken = new Map<string, RefreshGrantState>();
  private readonly refreshFamilies = new Map<string, RefreshGrantState>();

  /** Recorded `/oauth/token` form bodies. */
  readonly tokenRequests: URLSearchParams[] = [];
  /** Recorded discovery fetches. */
  discoveryRequests = 0;
  /** Recorded JWKS fetches. */
  jwksRequests = 0;
  /** Number of refresh-token reuse violations detected (must stay 0 under concurrent refreshes!). */
  refreshReuseViolations = 0;

  /** Claims placed into ID tokens minted by `authorization_code` and `refresh_token`. */
  idTokenClaims: Record<string, unknown> = {
    sub: "ls_user_1",
    name: "Ada Lovelace",
    email: "ada@acme.example",
    ls_org_id: "ls_org_acme",
    ls_org_name: "Acme Engineering",
    roles: ["admin"],
  };

  /** Optional delay (ms) injected into `/oauth/token` refresh responses to expose concurrency races. */
  refreshDelayMs = 0;
  /** When set, `/oauth/token` fails with a network error or 503 to simulate an unreachable provider. */
  unreachableMode: null | "network" | "http503" = null;
  /** When set, `/oauth/token` refresh returns HTTP 200 with this JSON body (simulating proxy glitches). */
  malformedRefresh200Body: Record<string, unknown> | null = null;
  /** When set, `/.well-known/jwks.json` fails with HTTP 503 or network error. */
  jwksOutageMode: null | "http503" | "network" = null;
  /** When true, all refresh grants are rejected with `invalid_grant`. */
  revokeAllRefreshes = false;

  constructor(readonly issuer = OIDC_ISSUER) {}

  reset(): void {
    this.codes.clear();
    this.refreshGrantsByToken.clear();
    this.refreshFamilies.clear();
    this.tokenRequests.length = 0;
    this.discoveryRequests = 0;
    this.jwksRequests = 0;
    this.refreshReuseViolations = 0;
    this.refreshDelayMs = 0;
    this.unreachableMode = null;
    this.malformedRefresh200Body = null;
    this.jwksOutageMode = null;
    this.revokeAllRefreshes = false;
    this.idTokenClaims = {
      sub: "ls_user_1",
      name: "Ada Lovelace",
      email: "ada@acme.example",
      ls_org_id: "ls_org_acme",
      ls_org_name: "Acme Engineering",
      roles: ["admin"],
    };
  }

  private async keys(): Promise<{ privateKey: CryptoKey; jwk: JWK }> {
    if (!this.keyPairPromise) {
      this.keyPairPromise = (async () => {
        const { privateKey, publicKey } = await generateKeyPair("ES256");
        const jwk = await exportJWK(publicKey);
        jwk.kid = "oidc-test-es256-1";
        jwk.alg = "ES256";
        jwk.use = "sig";
        return { privateKey, jwk };
      })();
    }
    return this.keyPairPromise;
  }

  async signIdToken(overrides: Record<string, unknown> = {}): Promise<string> {
    const { privateKey, jwk } = await this.keys();
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ ...this.idTokenClaims, ...overrides })
      .setProtectedHeader({ alg: "ES256", typ: "JWT", kid: jwk.kid })
      .setIssuer(this.issuer)
      .setAudience(typeof overrides.aud === "string" || Array.isArray(overrides.aud) ? overrides.aud : OIDC_CLIENT_ID)
      .setIssuedAt(now)
      .setExpirationTime(typeof overrides.exp === "number" ? overrides.exp : now + 3600)
      .sign(privateKey);
  }

  async signAccessToken(claims: Record<string, unknown> = {}): Promise<string> {
    const { privateKey, jwk } = await this.keys();
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      sub: "ls_user_1",
      organization_id: "ls_org_acme",
      azp: OIDC_CLI_CLIENT_ID,
      scope: "openid offline_access",
      ...claims,
    })
      .setProtectedHeader({ alg: "ES256", typ: "at+jwt", kid: jwk.kid })
      .setIssuer(this.issuer)
      .setAudience(typeof claims.aud === "string" || Array.isArray(claims.aud) ? claims.aud : `${APP_ORIGIN}/mcp`)
      .setIssuedAt(now)
      .setExpirationTime(typeof claims.exp === "number" ? claims.exp : now + 3600)
      .sign(privateKey);
  }

  /** Register an authorization code matching the PKCE challenge & nonce from `/auth/login`. */
  issueAuthCode(authorizeUrl: URL): string {
    const code = `oidc_code_${crypto.randomUUID()}`;
    this.codes.set(code, {
      codeChallenge: authorizeUrl.searchParams.get("code_challenge") ?? "",
      nonce: authorizeUrl.searchParams.get("nonce") ?? "",
      redirectUri: authorizeUrl.searchParams.get("redirect_uri") ?? "",
      clientId: authorizeUrl.searchParams.get("client_id") ?? "",
    });
    return code;
  }

  /** Mint an active rotating refresh token family directly (for testing legacy cookie migration). */
  mintRefreshToken(): string {
    const refreshToken = `idp_rt_${crypto.randomUUID()}`;
    const familyId = `fam_${crypto.randomUUID()}`;
    const state: RefreshGrantState = {
      familyId,
      activeToken: refreshToken,
      usedTokens: new Set(),
      revoked: false,
      claims: { ...this.idTokenClaims },
    };
    this.refreshFamilies.set(familyId, state);
    this.refreshGrantsByToken.set(refreshToken, state);
    return refreshToken;
  }

  /** Revoke every active refresh family for a subject (simulating user removal at the IdP). */
  revokeSubject(sub: string): void {
    for (const family of this.refreshFamilies.values()) {
      if (family.claims.sub === sub) {
        family.revoked = true;
      }
    }
  }

  /** Intercept requests to this issuer (leaving all other fetches untouched). */
  install(): () => void {
    const original = globalThis.fetch;
    const base = this.issuer.replace(/\/+$/, "");
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.startsWith(`${base}/`)) {
        return this.handle(request);
      }
      return original(request);
    }) as typeof fetch;
    return () => {
      globalThis.fetch = original;
    };
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const base = this.issuer.replace(/\/+$/, "");
    if (url.pathname === "/.well-known/openid-configuration") {
      this.discoveryRequests++;
      return Response.json({
        issuer: this.issuer,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        jwks_uri: `${base}/.well-known/jwks.json`,
        userinfo_endpoint: `${base}/oauth/userinfo`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["openid", "profile", "email", "offline_access"],
      });
    }
    if (url.pathname === "/.well-known/jwks.json") {
      this.jwksRequests++;
      if (this.jwksOutageMode === "network") {
        throw new TypeError("Simulated JWKS network outage");
      }
      if (this.jwksOutageMode === "http503") {
        return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
      }
      const { jwk } = await this.keys();
      return Response.json({ keys: [jwk] });
    }
    if (url.pathname === "/oauth/token" && request.method === "POST") {
      return this.handleToken(new URLSearchParams(await request.text()));
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  }

  private async handleToken(form: URLSearchParams): Promise<Response> {
    this.tokenRequests.push(form);
    const grantType = form.get("grant_type");

    if (grantType === "authorization_code") {
      const code = form.get("code") ?? "";
      const record = this.codes.get(code);
      this.codes.delete(code);
      if (!record) {
        return Response.json({ error: "invalid_grant", error_description: "Unknown code" }, { status: 400 });
      }
      const verifier = form.get("code_verifier") ?? "";
      const digest = await crypto.subtle.digest("SHA-256", utf8Bytes(verifier));
      const computedChallenge = toBase64Url(new Uint8Array(digest));
      if (computedChallenge !== record.codeChallenge) {
        return Response.json({ error: "invalid_grant", error_description: "PKCE mismatch" }, { status: 400 });
      }
      if (form.get("redirect_uri") !== record.redirectUri || form.get("client_id") !== record.clientId) {
        return Response.json({ error: "invalid_grant", error_description: "Client/redirect mismatch" }, { status: 400 });
      }

      const idToken = await this.signIdToken({ nonce: record.nonce, aud: record.clientId });
      const refreshToken = `idp_rt_${crypto.randomUUID()}`;
      const familyId = `fam_${crypto.randomUUID()}`;
      const state: RefreshGrantState = {
        familyId,
        activeToken: refreshToken,
        usedTokens: new Set(),
        revoked: false,
        claims: { ...this.idTokenClaims },
      };
      this.refreshFamilies.set(familyId, state);
      this.refreshGrantsByToken.set(refreshToken, state);

      return Response.json({
        token_type: "Bearer",
        expires_in: 3600,
        access_token: await this.signAccessToken({
          sub: this.idTokenClaims.sub,
          organization_id: this.idTokenClaims.ls_org_id,
          azp: record.clientId,
        }),
        id_token: idToken,
        refresh_token: refreshToken,
      });
    }

    if (grantType === "refresh_token") {
      if (this.unreachableMode === "network") {
        throw new TypeError("Simulated network failure reaching OIDC provider");
      }
      if (this.unreachableMode === "http503") {
        return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
      }
      if (this.malformedRefresh200Body !== null) {
        return Response.json(this.malformedRefresh200Body, { status: 200 });
      }
      if (this.refreshDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.refreshDelayMs));
      }

      const presented = form.get("refresh_token") ?? "";
      const state = this.refreshGrantsByToken.get(presented);
      if (!state || state.revoked || this.revokeAllRefreshes) {
        return Response.json({ error: "invalid_grant", error_description: "Refresh token revoked" }, { status: 400 });
      }
      if (state.usedTokens.has(presented) || state.activeToken !== presented) {
        // Strict refresh token rotation: reuse revokes the entire grant family!
        this.refreshReuseViolations++;
        state.revoked = true;
        return Response.json(
          { error: "invalid_grant", error_description: "Refresh token reuse detected; family revoked" },
          { status: 400 },
        );
      }

      state.usedTokens.add(presented);
      const nextRefresh = `idp_rt_${crypto.randomUUID()}`;
      state.activeToken = nextRefresh;
      this.refreshGrantsByToken.set(nextRefresh, state);

      const clientId = form.get("client_id") || OIDC_CLIENT_ID;
      const idToken = await this.signIdToken({ ...state.claims, ...this.idTokenClaims, aud: clientId });
      return Response.json({
        token_type: "Bearer",
        expires_in: 3600,
        access_token: await this.signAccessToken({
          sub: this.idTokenClaims.sub,
          organization_id: this.idTokenClaims.ls_org_id,
          azp: clientId,
        }),
        id_token: idToken,
        refresh_token: nextRefresh,
      });
    }

    return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
  }
}

export const fakeOidc = new FakeOidcProvider();
