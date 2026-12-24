import type {
  BouncerAccessTokenClaims,
  BouncerClient,
  BouncerIdTokenClaims,
  BouncerSessionResult,
} from "@bouncer/client";
import { FLAMINGO_ADMIN_SCOPES, FLAMINGO_MCP_SCOPES, FlamingoError } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import {
  bouncerApi,
  bouncerAuth,
  getBouncerClient,
  getBouncerIssuerUrl,
  inFlamingoEnvelope,
  isBouncerConfigured,
  resolveAppOrigin,
} from "./client.ts";
import { bouncerIdentity, provisionBouncerIdentity, syncBouncerAccessTokenToDos } from "./identity.ts";
import { SignInSessionError, type ReadSessionOptions } from "../sign-in/types.ts";
import type { BrowserSession, TemporaryWorkspaceProvisionResult } from "./types.ts";

export { SignInSessionError as BouncerSessionError };

/* ----------------------------- Sign-in routes and browser sessions ----------------------------- */

/**
 * Serve every route Bouncer needs: `/.well-known/bouncer.json`, the RFC 9728 metadata for `/mcp`,
 * and `/auth/login`, `/auth/callback`, `/auth/logout`, `/auth/session`, `/auth/switch-org`,
 * `/auth/impersonate`, `/auth/impersonate/stop`.
 * Returns `null` for any other request, and for all of them without Bouncer. Failures come back in Flamingo's error envelope.
 */
export async function handleBouncerRequest(request: Request, env: Env): Promise<Response | null> {
  if (!isBouncerConfigured(env)) return null;
  const response = await bouncerAuth(
    "Bouncer sign-in",
    getBouncerClient(env, resolveAppOrigin(env, request)).handleRequest(request),
  );
  if (!response || response.status < 400) return response;
  return inFlamingoEnvelope(response);
}

/**
 * The request's browser session (including any Bouncer-native admin impersonation).
 * Unless `refresh` is `false` the session may be refreshed with Bouncer and the response **must** carry
 * `setCookie`: refresh tokens are single use, so dropping the new cookie ends the session at the
 * next refresh. Pass `refresh: false` wherever the response does not forward it (WebSocket
 * upgrades, APIs that never set cookies). Pass `expectSessionId` on writes to reject stale forms
 * from before an impersonation started or ended in another tab.
 */
export async function readBouncerSession(
  request: Request,
  env: Env,
  options: ReadSessionOptions,
): Promise<BrowserSession> {
  if (env.EMULATOR?.readSession) {
    return env.EMULATOR.readSession(request);
  }
  if (!isBouncerConfigured(env)) return { session: null, setCookie: [], sessionMismatch: false, impersonationEnded: false };
  const origin = resolveAppOrigin(env, request);
  const { user, actor, sessionId, setCookie, sessionMismatch, impersonationEnded } = await bouncerAuth(
    "Bouncer session",
    currentSession(getBouncerClient(env, origin), request, options),
  );
  if (!user) return { session: null, setCookie, sessionMismatch, impersonationEnded };
  try {
    const session = await bouncerIdentity(getBouncerIssuerUrl(env), user, { sessionId, actor });
    await provisionBouncerIdentity(env, session, origin);
    return { session, setCookie, sessionMismatch, impersonationEnded };
  } catch (err) {
    if (setCookie.length > 0) {
      throw new SignInSessionError(err, setCookie);
    }
    throw err;
  }
}

async function currentSession(
  client: BouncerClient,
  request: Request,
  { refresh, expectSessionId }: ReadSessionOptions,
): Promise<BouncerSessionResult> {
  if (refresh !== "if-expired") return client.getSession(request, { refresh, expectSessionId });
  const asIs = await client.getSession(request, { refresh: false, expectSessionId });
  if (asIs.user || asIs.sessionMismatch) return asIs;
  // No session, or one that only Bouncer can still vouch for.
  return client.getSession(request, { refresh: true, expectSessionId });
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

/* ----------------------------- Temporary workspaces ----------------------------- */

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
      returnUri: `${resolvedOrigin}/console`,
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
