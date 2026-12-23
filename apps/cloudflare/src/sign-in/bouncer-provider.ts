import { FlamingoError } from "@flamingo/protocol";
import { isBouncerAccessToken, isJwtFromIssuer } from "../auth/tokens.ts";
import { getBouncerIssuerUrl, isBouncerConfigured } from "../bouncer/client.ts";
import { syncBouncerAccessTokenToDos, syncBouncerIdentityToDos } from "../bouncer/identity.ts";
import {
  handleBouncerRequest,
  readBouncerSession,
  verifyBouncerAccessToken,
  verifyBouncerIdToken,
} from "../bouncer/sessions.ts";
import type { BrowserSession } from "../bouncer/types.ts";
import type { Env } from "../env.ts";
import type {
  ReadSessionOptions,
  SignInCapabilities,
  SignInProvider,
  VerifiedIdentity,
  VerifyAccessTokenOptions,
} from "./types.ts";

export class BouncerSignInProvider implements SignInProvider {
  readonly id = "bouncer" as const;
  readonly name = "Bouncer";
  readonly issuer: string;
  readonly configured: boolean;
  readonly capabilities: SignInCapabilities;

  constructor(env: Env) {
    this.issuer = getBouncerIssuerUrl(env);
    this.configured = isBouncerConfigured(env);
    this.capabilities = {
      manageOrgs: this.configured,
      manageClients: this.configured,
      temporaryAccounts: this.configured && env.BOUNCER_TEMPORARY_ACCOUNTS !== "false",
      impersonation: this.configured,
    };
  }

  hasSessionCookie(request: Request): boolean {
    const cookieHeader = request.headers.get("Cookie");
    return Boolean(cookieHeader && cookieHeader.includes("bouncer_session="));
  }

  handleRequest(request: Request, env: Env): Promise<Response | null> {
    return handleBouncerRequest(request, env);
  }

  readSession(request: Request, env: Env, options: ReadSessionOptions): Promise<BrowserSession> {
    return readBouncerSession(request, env, options);
  }

  async verifyAccessToken(
    token: string,
    resource: string,
    env: Env,
    options?: VerifyAccessTokenOptions,
  ): Promise<VerifiedIdentity | null> {
    if (!isBouncerAccessToken(token, this.issuer)) {
      return null;
    }
    const expectedResource = resource || (options?.origin ? `${options.origin}/mcp` : "");
    const resolvedOrigin = options?.origin || (expectedResource ? new URL(expectedResource).origin : undefined);
    let claims;
    try {
      claims = await verifyBouncerAccessToken(env, token, expectedResource);
    } catch (err) {
      // Non-/mcp endpoints also accept Bouncer tokens minted directly for Flamingo's origin
      // audience (e.g. direct `POST /oauth/temporary` without an explicit RFC 8707 `resource`).
      if (
        !options?.requireOAuthOnly &&
        !resource &&
        resolvedOrigin &&
        expectedResource !== resolvedOrigin &&
        err instanceof FlamingoError &&
        err.code === "UNAUTHENTICATED"
      ) {
        claims = await verifyBouncerAccessToken(env, token, resolvedOrigin);
      } else {
        throw err;
      }
    }
    const synced = await syncBouncerAccessTokenToDos(env, claims, resolvedOrigin);
    return {
      orgId: synced.orgId,
      principalId: synced.principalId,
      principalType: synced.principalType,
      issuer: this.issuer,
      scopes: synced.scopes,
      agentKind: synced.agentKind,
      roles: synced.roles,
      claims,
      temporary: synced.temporary,
      temporaryExpiresAt: synced.temporaryExpiresAt !== null ? synced.temporaryExpiresAt * 1000 : null,
    };
  }

  async verifyIdToken(token: string, origin: string, env: Env): Promise<VerifiedIdentity | null> {
    if (token.split(".").length !== 3 || !isJwtFromIssuer(token, this.issuer)) {
      return null;
    }
    if (!origin) {
      throw new FlamingoError(
        "UNAUTHENTICATED",
        "Request origin is required to verify Bouncer ID token audience.",
      );
    }
    const claims = await verifyBouncerIdToken(env, token, origin);
    const synced = await syncBouncerIdentityToDos(env, claims, origin);
    return {
      orgId: synced.orgId,
      principalId: synced.userId,
      principalType: "user",
      issuer: this.issuer,
      scopes: ["*"],
      roles: synced.roles,
      claims,
      temporary: synced.temporary,
      temporaryExpiresAt: synced.temporaryExpiresAt !== null ? synced.temporaryExpiresAt * 1000 : null,
    };
  }
}
