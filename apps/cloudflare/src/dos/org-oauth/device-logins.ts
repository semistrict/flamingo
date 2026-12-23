import {
  createId,
  FlamingoError,
  generateSecret,
  type DeviceLoginOAuthError,
  type DeviceLoginTokenResponse,
} from "@flamingo/protocol";
import { sha256Hex, timingSafeEqualStrings } from "@flamingo/core";
import type { SignInEnvOverrides } from "../../sign-in/types.ts";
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

const REFRESH_TOKEN_RE = /^flgr_(org_[A-Za-z0-9]+)_(dvl_[A-Za-z0-9]+)_([a-f0-9]{32})[a-f0-9]{32}$/;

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
  /** Optional sealed upstream grant (e.g. OIDC refresh token) rechecked on every refresh. */
  upstream_grant: string | null;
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

/** Serialize concurrent refreshes of the same device login so rotating upstream refresh tokens are never reused. */
async function withLoginLock<T>(
  locks: Map<string, Promise<unknown>>,
  loginId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = locks.get(loginId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = prev.catch(() => {}).then(() => gate);
  locks.set(loginId, next);
  try {
    await prev.catch(() => {});
    return await fn();
  } finally {
    release();
    if (locks.get(loginId) === next) {
      locks.delete(loginId);
    }
  }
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
         (id, user_id, user_name, device_name, scopes_json, family_hash, refresh_hash, upstream_grant, refreshed_at, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.userId,
      input.userName,
      input.deviceName,
      JSON.stringify(input.scopes),
      familyHash,
      refresh.hash,
      input.upstreamGrant ?? null,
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

/**
 * Exchange a refresh token for new tokens. Each works once; reusing an old one ends the login.
 * When the device login carries a sealed upstream grant, refreshes run strictly one at a time per
 * login and recheck the upstream provider before issuing new Flamingo tokens.
 */
export async function refreshDeviceLogin(
  deps: OrgOAuthDependencies,
  refreshToken: string,
  locks: Map<string, Promise<unknown>>,
  envOverrides?: SignInEnvOverrides,
): Promise<DeviceLoginTokenResponse> {
  const orgId = deps.getOrgId();
  const parsed = parseRefreshToken(refreshToken);
  if (!parsed) throw invalidRefreshTokenError();

  return withLoginLock(locks, parsed.loginId, async () => {
    const presented = deviceLoginSync(deps, parsed.loginId);
    if (!presented) throw invalidRefreshTokenError();

    const [hash, familyHash] = await Promise.all([
      sha256Hex(refreshToken),
      sha256Hex(parsed.family),
    ]);

    const current = deviceLoginSync(deps, presented.id);
    if (!current) throw invalidRefreshTokenError();

    const checkNow = Date.now();
    const isRetry =
      hash === current.previous_refresh_hash && checkNow - current.refreshed_at <= REFRESH_RETRY_MS;
    if (hash !== current.refresh_hash && !isRetry) {
      // Only a token this login once had shows that two parties hold it.
      if (familyHash === current.family_hash) {
        deps.transactionSync(() => {
          const latest = deviceLoginSync(deps, current.id);
          if (latest) endDeviceLoginSync(deps, latest);
        });
      }
      throw invalidRefreshTokenError();
    }

    let nextUpstreamGrant = current.upstream_grant;
    if (current.upstream_grant && deps.revalidateDeviceLoginGrant) {
      // Throws UPSTREAM_UNAVAILABLE if the provider is unreachable (leaving the login intact).
      // Returns null when the user has lost access at the provider (ending the login below).
      const revalidated = await deps.revalidateDeviceLoginGrant(current.upstream_grant, envOverrides);
      if (revalidated === null) {
        deps.transactionSync(() => {
          const latest = deviceLoginSync(deps, current.id);
          if (latest) endDeviceLoginSync(deps, latest);
        });
        throw invalidRefreshTokenError();
      }
      nextUpstreamGrant = revalidated;
    }

    const [next, access] = await Promise.all([
      mintRefreshToken(orgId, current.id, parsed.family),
      mintAccessToken(deps, {
        principalId: current.user_id,
        principalType: "user",
        scopes: JSON.parse(current.scopes_json) as string[],
        deviceLoginId: current.id,
      }),
    ]);

    const refreshed = deps.transactionSync(() => {
      // Read again: revokeDeviceLogin may have run while awaiting upstream revalidation.
      const login = deviceLoginSync(deps, current.id);
      if (!login) return false;
      const now = Date.now();
      const retry = hash === login.previous_refresh_hash && now - login.refreshed_at <= REFRESH_RETRY_MS;
      if (hash !== login.refresh_hash && !retry) {
        if (familyHash === login.family_hash) endDeviceLoginSync(deps, login);
        return false;
      }
      pruneExpiredSync(deps, now);
      deps.sql.exec(
        `UPDATE _device_logins
           SET family_hash = ?, refresh_hash = ?, previous_refresh_hash = ?, upstream_grant = ?, refreshed_at = ?
         WHERE id = ?`,
        familyHash,
        next.hash,
        hash,
        nextUpstreamGrant,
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
  });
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
