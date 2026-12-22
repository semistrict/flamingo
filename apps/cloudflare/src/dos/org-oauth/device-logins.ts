import {
  createId,
  FlamingoError,
  generateSecret,
  type DeviceLoginOAuthError,
  type DeviceLoginTokenResponse,
} from "@flamingo/protocol";
import { sha256Hex, timingSafeEqualStrings } from "@flamingo/core";
import { pruneExpiredSync } from "./clients.ts";
import { mintAccessToken } from "./tokens.ts";
import type { CreateDeviceLoginInput, OrgOAuthDependencies } from "./types.ts";

/** Fixed from approval, never extended: access ends even if nobody remembers to sign the device out. */
const DEVICE_LOGIN_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
/**
 * How long the refresh token before the current one still works: a client whose response was lost
 * retries with it. After that, seeing it again means two parties hold it.
 */
const REFRESH_RETRY_MS = 60_000;

const REFRESH_TOKEN_RE = /^flgr_((?:org|tnt)_[A-Za-z0-9]+)_(dvl_[A-Za-z0-9]+)_([a-f0-9]{32})[a-f0-9]{32}$/;

type DeviceLoginRow = {
  id: string;
  user_id: string;
  user_name: string | null;
  device_name: string;
  scopes_json: string;
  /** `null` for logins from before it was recorded, until their next refresh. */
  family_hash: string | null;
  refresh_hash: string;
  previous_refresh_hash: string | null;
  refreshed_at: number;
  expires_at: number;
};

/**
 * The parts of a refresh token: `flgr_<orgId>_<loginId>_<family><secret>`. The family is a secret all
 * tokens of one login share, so an outdated token is told from an invented one: login ids are no
 * secret (the audit log shows them).
 */
export function parseRefreshToken(token: string): { orgId: string; loginId: string; family: string } | null {
  const match = REFRESH_TOKEN_RE.exec(token);
  return match ? { orgId: match[1]!, loginId: match[2]!, family: match[3]! } : null;
}

export function invalidRefreshTokenError(): FlamingoError {
  return new FlamingoError("UNAUTHENTICATED", "This sign-in has expired or was revoked.", {
    details: { oauthError: "invalid_grant" satisfies DeviceLoginOAuthError },
    hint: "Sign in again: npx @semistrict/flamingo login --device",
  });
}

/** Sign a device in as the user who approved it, and return its first tokens. */
export async function createDeviceLogin(
  deps: OrgOAuthDependencies,
  input: CreateDeviceLoginInput,
): Promise<DeviceLoginTokenResponse> {
  const id = createId("deviceLogin");
  const family = generateSecret(16);
  const [familyHash, refresh] = await Promise.all([sha256Hex(family), mintRefreshToken(deps.getOrgId(), id, family)]);
  const access = await mintAccessToken(deps, {
    principalId: input.userId,
    principalType: "user",
    scopes: input.scopes,
    deviceLoginId: id,
  });
  const now = Date.now();
  deps.transactionSync(() => {
    pruneExpiredSync(deps, now);
    deps.sql.exec(
      `INSERT INTO _device_logins
         (id, user_id, user_name, device_name, scopes_json, family_hash, refresh_hash, refreshed_at, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.userId,
      input.userName,
      input.deviceName,
      JSON.stringify(input.scopes),
      familyHash,
      refresh.hash,
      now,
      now + DEVICE_LOGIN_LIFETIME_MS,
      new Date(now).toISOString(),
    );
    access.storeSync();
    recordAuditSync(deps, "device_login.create", {
      id,
      user_id: input.userId,
      user_name: input.userName,
      device_name: input.deviceName,
      scopes_json: JSON.stringify(input.scopes),
    });
  });
  return { ...access.response, refresh_token: refresh.token };
}

/** Exchange a refresh token for new tokens. Each works once; reusing an old one ends the login. */
export async function refreshDeviceLogin(
  deps: OrgOAuthDependencies,
  refreshToken: string,
): Promise<DeviceLoginTokenResponse> {
  const orgId = deps.getOrgId();
  const parsed = parseRefreshToken(refreshToken);
  const presented = parsed ? deviceLoginSync(deps, parsed.loginId) : undefined;
  if (!parsed || !presented) throw invalidRefreshTokenError();

  const [hash, familyHash, next, access] = await Promise.all([
    sha256Hex(refreshToken),
    sha256Hex(parsed.family),
    mintRefreshToken(orgId, presented.id, parsed.family),
    mintAccessToken(deps, {
      principalId: presented.user_id,
      principalType: "user",
      scopes: JSON.parse(presented.scopes_json) as string[],
      deviceLoginId: presented.id,
    }),
  ]);
  const refreshed = deps.transactionSync(() => {
    // Read again: another refresh or a sign-out may have run while hashing.
    const login = deviceLoginSync(deps, presented.id);
    if (!login) return false;
    const now = Date.now();
    const retry = hash === login.previous_refresh_hash && now - login.refreshed_at <= REFRESH_RETRY_MS;
    if (hash !== login.refresh_hash && !retry) {
      // Only a token this login once had shows that two parties hold it.
      if (familyHash === login.family_hash) endDeviceLoginSync(deps, login);
      return false;
    }
    pruneExpiredSync(deps, now);
    deps.sql.exec(
      "UPDATE _device_logins SET family_hash = ?, refresh_hash = ?, previous_refresh_hash = ?, refreshed_at = ? WHERE id = ?",
      familyHash,
      next.hash,
      hash,
      // A retry does not extend the time in which the old token works.
      retry ? login.refreshed_at : now,
      login.id,
    );
    access.storeSync();
    return true;
  });
  // Thrown outside the transaction, which would otherwise undo ending the login.
  if (!refreshed) throw invalidRefreshTokenError();
  return { ...access.response, refresh_token: next.token };
}

/** Sign a device out, given its refresh token. Unknown and outdated tokens are ignored (RFC 7009). */
export async function revokeDeviceLogin(deps: OrgOAuthDependencies, refreshToken: string): Promise<void> {
  deps.getOrgId();
  const loginId = parseRefreshToken(refreshToken)?.loginId;
  const hash = await sha256Hex(refreshToken);
  const login = loginId ? deviceLoginSync(deps, loginId) : undefined;
  if (!login || !(await timingSafeEqualStrings(login.refresh_hash, hash))) return;
  deps.transactionSync(() => endDeviceLoginSync(deps, login));
}

function deviceLoginSync(deps: OrgOAuthDependencies, id: string): DeviceLoginRow | undefined {
  return deps.sql
    .exec<DeviceLoginRow>("SELECT * FROM _device_logins WHERE id = ? AND expires_at > ?", id, Date.now())
    .toArray()[0];
}

function endDeviceLoginSync(deps: OrgOAuthDependencies, login: DeviceLoginRow): void {
  deps.sql.exec("DELETE FROM _oauth_tokens WHERE device_login_id = ?", login.id);
  deps.sql.exec("DELETE FROM _device_logins WHERE id = ?", login.id);
  recordAuditSync(deps, "device_login.revoke", login);
}

async function mintRefreshToken(
  orgId: string,
  loginId: string,
  family: string,
): Promise<{ token: string; hash: string }> {
  const token = `flgr_${orgId}_${loginId}_${family}${generateSecret(16)}`;
  return { token, hash: await sha256Hex(token) };
}

function recordAuditSync(
  deps: OrgOAuthDependencies,
  action: "device_login.create" | "device_login.revoke",
  login: Pick<DeviceLoginRow, "id" | "user_id" | "user_name" | "device_name" | "scopes_json">,
): void {
  deps.recordAuditSync({
    action,
    resourceType: "device_login",
    resourceId: login.id,
    resourceName: login.device_name,
    actor: {
      id: login.user_id,
      type: "user",
      ...(login.user_name ? { name: login.user_name } : {}),
      source: "api",
    },
    details: { scopes: JSON.parse(login.scopes_json) as string[] },
    nowIso: new Date().toISOString(),
  });
}
