import {
  DEVICE_CODE_GRANT_TYPE,
  doNames,
  FLAMINGO_ADMIN_SCOPES,
  FLAMINGO_CLI_CLIENT_ID,
  FLAMINGO_MCP_SCOPES,
  FlamingoError,
  hasScope,
  MAX_DEVICE_NAME_LENGTH,
  toFlamingoError,
  type AuthContext,
  type DeviceAuthorizationResponse,
  type DeviceLoginOAuthError,
  type DeviceLoginTokenResponse,
} from "@flamingo/protocol";
import { authDisplayName } from "@flamingo/core";
import { isPersonalCredential } from "../auth.ts";
import { createDeviceCode, formatUserCode, generateUserCode, parseDeviceCode, parseUserCode } from "../device-codes.ts";
import { invalidRefreshTokenError, parseRefreshToken } from "../dos/org-oauth/device-logins.ts";
import type { FlamingoSession } from "../bouncer.ts";
import type { Env } from "../env.ts";
import { bearerTokenFrom } from "../http.ts";
import { resolvePrimaryOrigin } from "../lib/site-url.ts";
import { readOAuthParams, resolveApprover } from "./oauth-shared.ts";

/**
 * Device login (RFC 8628), for a CLI on a machine other than the browser's: Flamingo issues the
 * codes and tokens itself. It does not know how people sign in to this site: the caller passes
 * `readSession`, and nothing here may depend on Bouncer.
 *
 * 1. `POST /oauth/device_authorization`: the client gets a device code and a code to show.
 * 2. `/device` (page) and `POST /oauth/device`: a signed-in person approves or refuses that code.
 * 3. `POST /oauth/token`: the client polls with its device code, and later refreshes its tokens.
 * 4. `POST /oauth/revoke`: the client signs out.
 */

const CODE_LIFETIME_SECONDS = 15 * 60;
const POLL_INTERVAL_SECONDS = 5;
const NO_STORE = { headers: { "Cache-Control": "no-store" } };

const MEMBER_SCOPES: ReadonlySet<string> = new Set(FLAMINGO_MCP_SCOPES);
const ADMIN_SCOPES: ReadonlySet<string> = new Set(FLAMINGO_ADMIN_SCOPES);

/** What `/.well-known/oauth-authorization-server` says about device login. */
export const DEVICE_LOGIN_METADATA = {
  authorizationPath: "/oauth/device_authorization",
  revocationPath: "/oauth/revoke",
  grantTypes: [DEVICE_CODE_GRANT_TYPE, "refresh_token"],
} as const;

/** Who is signed in to this site in the request's browser, or `null`. */
export type ReadSession = (request: Request, env: Env) => Promise<FlamingoSession | null>;

export async function handleDeviceLoginRequest(
  request: Request,
  env: Env,
  url: URL,
  readSession: ReadSession,
): Promise<Response | null> {
  if (request.method !== "POST") return null;
  switch (url.pathname) {
    case DEVICE_LOGIN_METADATA.authorizationPath:
      return Response.json(await startDeviceLogin(request, env, url), NO_STORE);
    case "/oauth/device":
      return Response.json(await decideDeviceLogin(request, env, url, readSession), NO_STORE);
    case DEVICE_LOGIN_METADATA.revocationPath: {
      const { token } = await readOAuthParams(request);
      const orgId = token && parseRefreshToken(token)?.orgId;
      if (orgId) await env.ORG_DO.getByName(doNames.org(orgId)).revokeDeviceLogin(token);
      return Response.json({}, NO_STORE);
    }
    default:
      return null;
  }
}

async function startDeviceLogin(request: Request, env: Env, url: URL): Promise<DeviceAuthorizationResponse> {
  const params = await readOAuthParams(request);
  requireCliClient(params.client_id);
  const requested = (params.scope ?? FLAMINGO_MCP_SCOPES.join(" ")).split(/\s+/);
  const scopes = [...new Set(requested)].filter((scope) => MEMBER_SCOPES.has(scope) || ADMIN_SCOPES.has(scope));
  if (scopes.length === 0) {
    throw new FlamingoError("INVALID_QUERY", "Device login must request at least one supported scope.", {
      hint: `Supported scopes: ${[...MEMBER_SCOPES, ...ADMIN_SCOPES].join(", ")}.`,
    });
  }
  const deviceName = printable(params.device_name ?? "").slice(0, MAX_DEVICE_NAME_LENGTH) || "Unnamed device";

  for (;;) {
    const userCode = generateUserCode();
    const { deviceCode, secret } = createDeviceCode(userCode);
    const opened = await env.USER_DO.getByName(doNames.deviceCode(userCode)).openDeviceCode({
      secret,
      deviceName,
      scopes,
      expiresAt: Date.now() + CODE_LIFETIME_SECONDS * 1000,
      intervalMs: POLL_INTERVAL_SECONDS * 1000,
    });
    // Another login is using this code: draw a new one.
    if (!opened) continue;
    const page = new URL("/device", resolvePrimaryOrigin(env, url));
    const direct = new URL(page);
    direct.searchParams.set("user_code", formatUserCode(userCode));
    return {
      device_code: deviceCode,
      user_code: formatUserCode(userCode),
      verification_uri: page.href,
      verification_uri_complete: direct.href,
      expires_in: CODE_LIFETIME_SECONDS,
      interval: POLL_INTERVAL_SECONDS,
    };
  }
}

/** Approve or refuse a login, from the `/device` page or with a bearer credential. */
async function decideDeviceLogin(
  request: Request,
  env: Env,
  url: URL,
  readSession: ReadSession,
): Promise<{ status: "approved" | "denied" }> {
  const params = await readOAuthParams(request);
  const userCode = parseUserCode(params.user_code ?? "");
  if (!userCode) throw unknownUserCodeError();
  if (params.action !== "approve" && params.action !== "deny") {
    throw new FlamingoError("INVALID_QUERY", "'action' must be 'approve' or 'deny'.");
  }
  const token = bearerTokenFrom(request) ?? (params.user_token?.trim() || null);
  const { auth, uid } = await resolveApprover(env, request, url, {
    session: token ? null : await readSession(request, env),
    token,
    orgId: params.org_id?.trim() || undefined,
  });

  const code = env.USER_DO.getByName(doNames.deviceCode(userCode));
  const pending = await code.pendingDeviceCode();
  if (!pending) throw unknownUserCodeError();
  if (params.action === "deny") {
    if (!(await code.decideDeviceCode(null))) throw unknownUserCodeError();
    return { status: "denied" };
  }

  assertMayApprove(auth, token);
  const scopes = pending.scopes.filter((scope) => mayGrant(auth, scope));
  if (scopes.length === 0) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "Your credential has none of the permissions this device asks for.", {
      details: { requestedScopes: pending.scopes },
    });
  }
  const userName =
    authDisplayName(auth) ?? (await env.USER_DO.getByName(doNames.user(uid)).getUser())?.displayName ?? null;
  if (!(await code.decideDeviceCode({ orgId: auth.orgId, userId: uid, userName, scopes }))) {
    throw unknownUserCodeError();
  }
  return { status: "approved" };
}

/**
 * A device login lasts months, so only a person's own sign-in may start one: not an agent, and not
 * an access token, which a client holds for an hour on someone's behalf.
 */
function assertMayApprove(auth: AuthContext, token: string | null): void {
  if (auth.principalType !== "user") {
    throw new FlamingoError("FORBIDDEN_SCOPE", "Only a person can approve a device login.", {
      hint: "Agents sign in with their own OAuth client credentials.",
    });
  }
  if (token && !isPersonalCredential(token)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "An OAuth access token cannot approve a device login.", {
      hint: "Approve it signed in to your browser, or with your API key or OIDC ID token.",
    });
  }
  if (auth.temporary) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "Claim this temporary workspace before signing in other devices.", {
      hint: "For another temporary workspace, run: npx @semistrict/flamingo login --temporary",
    });
  }
}

function mayGrant(auth: AuthContext, scope: string): boolean {
  if (ADMIN_SCOPES.has(scope) && !auth.member?.roles.includes("admin")) return false;
  return hasScope(auth, scope);
}

/** The `/oauth/token` grants of device login, or `null` for any other grant. */
export async function redeemDeviceLoginGrant(
  env: Env,
  params: Record<string, string | undefined>,
): Promise<Response | null> {
  if (params.grant_type === DEVICE_CODE_GRANT_TYPE) {
    requireCliClient(params.client_id);
    return Response.json(await redeemDeviceCode(env, params.device_code ?? ""), NO_STORE);
  }
  if (params.grant_type === "refresh_token") {
    requireCliClient(params.client_id);
    return Response.json(await refreshTokens(env, params.refresh_token ?? ""), NO_STORE);
  }
  return null;
}

async function redeemDeviceCode(env: Env, deviceCode: string): Promise<DeviceLoginTokenResponse> {
  const code = parseDeviceCode(deviceCode);
  if (!code) throw deviceCodeError("expired_token");
  const redemption = await env.USER_DO.getByName(doNames.deviceCode(code.userCode)).redeemDeviceCode(code.secret);
  switch (redemption.status) {
    case "approved": {
      const { orgId, ...user } = redemption.approval;
      return env.ORG_DO.getByName(doNames.org(orgId)).createDeviceLogin({ ...user, deviceName: redemption.deviceName });
    }
    case "pending":
      throw deviceCodeError("authorization_pending");
    case "slow_down":
      throw deviceCodeError("slow_down");
    case "denied":
      throw deviceCodeError("access_denied");
    case "unknown":
      throw deviceCodeError("expired_token");
  }
}

async function refreshTokens(env: Env, refreshToken: string): Promise<DeviceLoginTokenResponse> {
  const orgId = parseRefreshToken(refreshToken)?.orgId;
  if (!orgId) throw invalidRefreshTokenError();
  try {
    return await env.ORG_DO.getByName(doNames.org(orgId)).refreshDeviceLogin(refreshToken);
  } catch (err) {
    // The organization itself is gone.
    throw toFlamingoError(err).code === "NOT_FOUND" ? invalidRefreshTokenError() : err;
  }
}

function requireCliClient(clientId: string | undefined): void {
  if (clientId === FLAMINGO_CLI_CLIENT_ID) return;
  throw new FlamingoError("INVALID_QUERY", `Unknown client_id for device login: '${clientId ?? ""}'.`, {
    hint: `Device login is for the Flamingo CLI (client_id '${FLAMINGO_CLI_CLIENT_ID}').`,
  });
}

function unknownUserCodeError(): FlamingoError {
  return new FlamingoError("NOT_FOUND", "This code is wrong, has expired or was already used.", {
    hint: "Check the code in your terminal, or run 'npx @semistrict/flamingo login --device' again for a new one.",
  });
}

function deviceCodeError(oauthError: DeviceLoginOAuthError): FlamingoError {
  const details = { oauthError };
  switch (oauthError) {
    case "authorization_pending":
      return new FlamingoError("UNAUTHENTICATED", "This login is waiting for approval.", {
        status: 400,
        retryable: true,
        details,
        hint: "Keep polling at the interval you were given.",
      });
    case "slow_down":
      return new FlamingoError("RATE_LIMITED", "Polling too fast.", {
        details,
        hint: "Wait 5 seconds longer between polls.",
      });
    case "access_denied":
      return new FlamingoError("FORBIDDEN_SCOPE", "The login was refused.", {
        details,
        hint: "If that was a mistake, run 'npx @semistrict/flamingo login --device' again.",
      });
    default:
      return new FlamingoError("TOKEN_EXPIRED", "This login code has expired or was already used.", {
        retryable: false,
        details,
        hint: "Run 'npx @semistrict/flamingo login --device' again for a new code.",
      });
  }
}

/** Drop control and bidirectional formatting characters, which could disguise a name. */
function printable(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
}
