import { SELF } from "cloudflare:test";
import { normalizeShortAccessToken } from "@bouncer/client";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import {
  createMlDsa65TestKey,
  decodeJwtHeader,
  fromB64Url,
  signMlDsa65TestJwt,
  toB64Url,
  verifyMlDsa65TestJwt,
} from "./ml-dsa-jwt.ts";

export const BOUNCER_ISSUER = "https://bouncer.semistrict.com";
export const APP_ORIGIN = "https://flamingo.test";
/** The SDK's session cookie on an https origin. */
export const SESSION_COOKIE = "__Host-bouncer_session";

/** The `name=value` pair of the session cookie a response sets, or `null`. */
export function sessionCookieFrom(response: Response): string | null {
  const header = response.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  return header ? header.split(";")[0]! : null;
}

const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

/** A management API call Bouncer received: the user it acted for and the JSON body. */
export interface FakeBouncerApiCall {
  method: string;
  /** Path and query, e.g. `/api/v1/orgs/org_1/clients`. */
  path: string;
  actSub: string | null;
  body: unknown;
}

type ApiHandler = (call: FakeBouncerApiCall) => Response | Promise<Response>;

function oauthError(error: string, description: string, status = 400): Response {
  return Response.json({ error, error_description: description }, { status });
}

/**
 * A stand-in for Bouncer that speaks its app protocol (docs/app-protocol.md in the Bouncer repo):
 * it publishes an ML-DSA-65 signing key and an ML-KEM-768 policy key in its JWKS, checks the
 * app's client assertion against the keys in the app's own `/.well-known/bouncer.json`, issues
 * `bapp_` app tokens, and accepts only those on the management API.
 *
 * One instance serves every test: the Worker caches Bouncer's JWKS and its sealed
 * `bouncer.json` across requests, so the keys must not change between tests.
 */
class FakeBouncer {
  readonly signingKey = createMlDsa65TestKey("bouncer-test-sig");
  private readonly kem = { kid: "kem_test", ...ml_kem768.keygen() };

  /** Every `/oauth/token` request, in order. */
  readonly tokenRequests: URLSearchParams[] = [];
  /** Every management API call, in order. */
  readonly apiCalls: FakeBouncerApiCall[] = [];
  /** Every token revoked at `/oauth/revoke`, in order. */
  readonly revokedTokens: string[] = [];
  /** The response to user grants (`authorization_code`, `refresh_token`): `id_token`, `access_token`, ... */
  userTokens: Record<string, unknown> = {};
  /** The response to a static client's `client_credentials` grant. */
  agentTokens: Record<string, unknown> = {};
  /** Refuse refresh grants with `invalid_grant`, as Bouncer does for a revoked or reused token. */
  refuseRefresh = false;

  private readonly appTokens = new Set<string>();
  /** Opaque access tokens (`bat_...`) and the claims Bouncer fixed when it minted them. */
  private readonly opaqueTokens = new Map<string, Record<string, unknown>>();
  /** Every `/oauth/introspect` call: the token, the resource asked about, and the caller's bearer. */
  readonly introspections: Array<{ token: string; resource: string; bearer: string }> = [];
  /** Every `/oauth/temporary` call: the parsed body, bearer, and forwarded client IP header. */
  readonly temporaryRequests: Array<{ body: Record<string, unknown>; bearer: string; clientIp: string | null }> = [];
  private readonly apiHandlers = new Map<string, ApiHandler>();

  /** Clear recorded requests, token responses, and management API handlers. */
  reset(): void {
    this.tokenRequests.length = 0;
    this.apiCalls.length = 0;
    this.revokedTokens.length = 0;
    this.introspections.length = 0;
    this.temporaryRequests.length = 0;
    this.userTokens = {};
    this.agentTokens = {};
    this.refuseRefresh = false;
    this.apiHandlers.clear();
  }

  /** Answer `method path` (path and query) on the management API. */
  onApi(method: string, path: string, handler: ApiHandler): void {
    this.apiHandlers.set(`${method} ${path}`, handler);
  }

  signIdToken(claims: Record<string, unknown>): string {
    return signMlDsa65TestJwt(
      this.signingKey.secretKey,
      { typ: "JWT", kid: this.signingKey.kid },
      { iss: BOUNCER_ISSUER, aud: APP_ORIGIN, role: "member", ...claims },
    );
  }

  signAccessToken(claims: Record<string, unknown>): string {
    return signMlDsa65TestJwt(
      this.signingKey.secretKey,
      { typ: "at+jwt", kid: this.signingKey.kid },
      { iss: BOUNCER_ISSUER, aud: `${APP_ORIGIN}/mcp`, scope: "openid", actor_type: "user", role: "member", ...claims },
    );
  }

  /** Mint an opaque access token (`bat_` + 43 characters) carrying `claims`, as Bouncer does by default. */
  issueOpaqueAccessToken(claims: Record<string, unknown>): string {
    const token = `bat_${toB64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
    const nowSec = Math.floor(Date.now() / 1000);
    this.opaqueTokens.set(token, {
      iss: BOUNCER_ISSUER,
      aud: `${APP_ORIGIN}/mcp`,
      scope: "openid",
      actor_type: "user",
      role: "member",
      iat: nowSec,
      exp: nowSec + 3600,
      ...claims,
    });
    return token;
  }

  /** Mint a 12-char Crockford Base32 short opaque access token carrying `claims`. */
  issueShortAccessToken(claims: Record<string, unknown>): string {
    const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    const token = Array.from(bytes, (b) => alphabet[b & 31]!).join("");
    const nowSec = Math.floor(Date.now() / 1000);
    this.opaqueTokens.set(token, {
      iss: BOUNCER_ISSUER,
      aud: `${APP_ORIGIN}/mcp`,
      scope: "org:read data:read data:write",
      actor_type: "user",
      role: "admin",
      roles: ["admin"],
      iat: nowSec,
      exp: nowSec + 3600,
      ...claims,
    });
    return token;
  }

  /** Replace stored claims for an issued opaque access token (e.g. simulating live temporary -> claimed promotion). */
  setOpaqueAccessTokenClaims(token: string, claims: Record<string, unknown> | null): void {
    if (claims === null) {
      this.opaqueTokens.delete(token);
      return;
    }
    const existing = this.opaqueTokens.get(token) ?? {};
    this.opaqueTokens.set(token, { ...existing, ...claims });
  }

  /**
   * Sign in through Flamingo's `/auth/login` and `/auth/callback`, with `tokens` (at least an
   * `id_token`) as Bouncer's token response; returns the session cookie pair.
   */
  async signIn(tokens: Record<string, unknown>, returnTo = "/console"): Promise<string> {
    this.userTokens = { access_token: "bnc_access", refresh_token: `rt_${crypto.randomUUID()}`, ...tokens };
    const login = await SELF.fetch(`${APP_ORIGIN}/auth/login?return_to=${encodeURIComponent(returnTo)}`, {
      redirect: "manual",
    });
    const state = new URL(login.headers.get("Location")!).searchParams.get("state")!;
    const callback = await SELF.fetch(`${APP_ORIGIN}/auth/callback?code=c&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: login.headers.getSetCookie()[0]!.split(";")[0]! },
      redirect: "manual",
    });
    const cookie = sessionCookieFrom(callback);
    if (!cookie) throw new Error(`sign-in failed: ${callback.status} ${callback.headers.get("Location")}`);
    return cookie;
  }

  /** Route Bouncer requests here and app-origin requests to the Worker; returns the restore function. */
  install(): () => void {
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.startsWith(`${BOUNCER_ISSUER}/`)) return this.handle(request);
      if (request.url.startsWith(`${APP_ORIGIN}/`)) return SELF.fetch(request);
      return original(request);
    }) as typeof fetch;
    return () => {
      globalThis.fetch = original;
    };
  }

  /** The policy the app sealed into its `/.well-known/bouncer.json`, opened as Bouncer would. */
  async readPolicy(): Promise<unknown> {
    const doc = await this.appDocument();
    const { ek, iv, ct, kid } = doc.policy;
    if (kid !== this.kem.kid) throw new Error(`policy sealed to unknown key ${kid}`);
    const sharedSecret = ml_kem768.decapsulate(fromB64Url(ek), this.kem.secretKey);
    const ikm = await crypto.subtle.importKey("raw", new Uint8Array(sharedSecret), "HKDF", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(0),
        info: new TextEncoder().encode(`bouncer-policy-v1:${APP_ORIGIN}`),
      },
      ikm,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64Url(iv), additionalData: new TextEncoder().encode(APP_ORIGIN) },
      key,
      fromB64Url(ct),
    );
    return JSON.parse(new TextDecoder().decode(plaintext));
  }

  private async appDocument(): Promise<{
    origin: string;
    keys: Array<{ kid: string; alg: string; public_key: string }>;
    policy: { kid: string; ek: string; iv: string; ct: string };
  }> {
    const res = await SELF.fetch(`${APP_ORIGIN}/.well-known/bouncer.json`, { redirect: "manual" });
    if (res.status !== 200) throw new Error(`bouncer.json returned ${res.status}`);
    return res.json();
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/.well-known/jwks.json") {
      return Response.json({
        keys: [
          this.signingKey.jwk,
          { kty: "AKP", alg: "ML-KEM-768", use: "enc", kid: this.kem.kid, pub: toB64Url(this.kem.publicKey) },
        ],
      });
    }
    if (url.pathname === "/oauth/token" && request.method === "POST") {
      return this.token(new URLSearchParams(await request.text()));
    }
    if (url.pathname === "/oauth/revoke") {
      const token = new URLSearchParams(await request.text()).get("token");
      if (token) this.revokedTokens.push(token);
      return new Response(null, { status: 200 });
    }
    if (url.pathname === "/oauth/introspect" && request.method === "POST") return this.introspect(request);
    if (url.pathname === "/oauth/temporary" && request.method === "POST") return this.temporary(request);
    if (url.pathname.startsWith("/api/v1/")) return this.api(request, url);
    return oauthError("not_found", `${request.method} ${url.pathname}`, 404);
  }

  /** Whether `form` carries a valid client assertion signed by a key in the app's `bouncer.json`. */
  private async hasValidClientAssertion(form: URLSearchParams): Promise<boolean> {
    const assertion = form.get("client_assertion");
    if (form.get("client_id") !== APP_ORIGIN || form.get("client_assertion_type") !== CLIENT_ASSERTION_TYPE || !assertion) {
      return false;
    }
    const doc = await this.appDocument();
    const key = doc.keys.find((k) => k.kid === decodeJwtHeader(assertion).kid && k.alg === "ML-DSA-65");
    const verified = key ? verifyMlDsa65TestJwt(assertion, fromB64Url(key.public_key)) : null;
    const nowSec = Math.floor(Date.now() / 1000);
    return (
      verified !== null &&
      verified.payload.iss === APP_ORIGIN &&
      verified.payload.sub === APP_ORIGIN &&
      verified.payload.aud === `${BOUNCER_ISSUER}/oauth/token` &&
      typeof verified.payload.exp === "number" &&
      verified.payload.exp > nowSec
    );
  }

  private async token(form: URLSearchParams): Promise<Response> {
    this.tokenRequests.push(form);
    const grant = form.get("grant_type");
    if (grant === "client_credentials" && form.has("client_secret")) {
      return Response.json({ token_type: "Bearer", expires_in: 3600, ...this.agentTokens });
    }
    if (!(await this.hasValidClientAssertion(form))) {
      return oauthError("invalid_client", "missing or invalid client assertion", 401);
    }
    if (grant === "client_credentials") {
      const token = `bapp_${crypto.randomUUID()}`;
      this.appTokens.add(token);
      return Response.json({ access_token: token, token_type: "Bearer", expires_in: 600 });
    }
    if (grant === "refresh_token" && this.refuseRefresh) {
      return oauthError("invalid_grant", "refresh token revoked");
    }
    if (grant === "authorization_code" || grant === "refresh_token") {
      return Response.json({ token_type: "Bearer", expires_in: 3600, ...this.userTokens });
    }
    return oauthError("unsupported_grant_type", String(grant));
  }

  /** RFC 7662, authenticated with the app token: active only for the exact audience the token was minted for. */
  private async introspect(request: Request): Promise<Response> {
    const bearer = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
    const form = new URLSearchParams(await request.text());
    const rawToken = form.get("token") ?? "";
    this.introspections.push({ token: rawToken, resource: form.get("resource") ?? "", bearer });
    if (!this.appTokens.has(bearer)) return oauthError("invalid_client", "app token required", 401);
    const canonical = normalizeShortAccessToken(rawToken) ?? rawToken;
    const claims = this.opaqueTokens.get(canonical);
    if (!claims || claims.aud !== form.get("resource")) return Response.json({ active: false });
    return Response.json({ active: true, token_type: "Bearer", ...claims });
  }

  /** App-proxied or direct temporary account provisioning (`POST /oauth/temporary`). */
  private async temporary(request: Request): Promise<Response> {
    const bearer = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const clientIp = request.headers.get("Bouncer-Client-IP");
    this.temporaryRequests.push({ body, bearer, clientIp });
    if (bearer && !this.appTokens.has(bearer)) {
      return oauthError("invalid_client", "invalid app token", 401);
    }
    const clientId = typeof body.client_id === "string" ? body.client_id : APP_ORIGIN;
    const resource = typeof body.resource === "string" && body.resource ? body.resource : clientId;
    const scope = typeof body.scope === "string" && body.scope ? body.scope : "org:read data:read data:write";
    const workspaceName =
      typeof body.workspace_name === "string" && body.workspace_name.trim()
        ? body.workspace_name.trim()
        : "Temporary Workspace";
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAtSec = nowSec + 3600;
    const bouncerOrgId = `org_tmp_${crypto.randomUUID().slice(0, 8)}`;
    const sub = `usr_tmp_${crypto.randomUUID().slice(0, 8)}`;
    const claims = {
      sub,
      client_id: clientId,
      aud: resource,
      scope,
      org_id: bouncerOrgId,
      org_name: workspaceName,
      actor_type: "user",
      role: "admin",
      roles: ["admin"],
      temporary: true,
      temporary_expires_at: expiresAtSec,
      iat: nowSec,
      exp: expiresAtSec,
    };
    const tokenFormat = body.token_format === "default" ? "default" : "short";
    const accessToken =
      tokenFormat === "short" ? this.issueShortAccessToken(claims) : this.issueOpaqueAccessToken(claims);
    const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    const claimToken = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => alphabet[b & 31]!).join("");
    return Response.json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 3600,
      scope,
      temporary: true,
      temporary_expires_at: expiresAtSec,
      claim_url: `${BOUNCER_ISSUER}/claim?token=${claimToken}`,
      org_id: bouncerOrgId,
    });
  }

  private async api(request: Request, url: URL): Promise<Response> {
    const bearer = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
    if (!this.appTokens.has(bearer)) {
      return Response.json({ error: { code: "unauthorized", message: "app token required" } }, { status: 401 });
    }
    const text = await request.text();
    const call: FakeBouncerApiCall = {
      method: request.method,
      path: url.pathname + url.search,
      actSub: request.headers.get("Bouncer-Act-Sub"),
      body: text ? (JSON.parse(text) as unknown) : null,
    };
    this.apiCalls.push(call);
    const handler = this.apiHandlers.get(`${call.method} ${call.path}`);
    if (!handler) {
      return Response.json({ error: { code: "not_found", message: `${call.method} ${call.path}` } }, { status: 404 });
    }
    return handler(call);
  }
}

export const fakeBouncer = new FakeBouncer();
