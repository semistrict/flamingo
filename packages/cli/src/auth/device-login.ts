import { setTimeout as delay } from "node:timers/promises";
import {
  DEVICE_CODE_GRANT_TYPE,
  errorFromResponse,
  FLAMINGO_ADMIN_SCOPES,
  FLAMINGO_CLI_CLIENT_ID,
  FLAMINGO_MCP_SCOPES,
  FlamingoError,
  type DeviceAuthorizationResponse,
  type DeviceLoginTokenResponse,
} from "@flamingo/protocol";
import type { CredentialStore, PendingDeviceLogin } from "./credential-store.ts";
import { loginServerFlag } from "./sign-in-hint.ts";

/**
 * Device login (RFC 8628) against Flamingo's own OAuth endpoints: the user approves a code in a
 * browser on any machine, while the CLI polls. Unlike `login.ts`, nothing listens on this machine.
 */

/** How much longer to wait between polls each time the server says to slow down (RFC 8628 §3.5). */
const SLOW_DOWN_SECONDS = 5;

export interface DeviceLoginTarget {
  mcpUrl: string;
  store: CredentialStore;
  fetch?: typeof globalThis.fetch;
}

/**
 * The login waiting for approval: the one an earlier, interrupted command started, or a new one.
 * It is stored before anyone sees its code, so whichever command runs next can finish it.
 */
export async function startDeviceLogin(target: DeviceLoginTarget, deviceName: string): Promise<PendingDeviceLogin> {
  const { pendingDeviceLogin } = await target.store.get(target.mcpUrl);
  if (pendingDeviceLogin && Date.parse(pendingDeviceLogin.expiresAt) > Date.now()) return pendingDeviceLogin;

  await requireDeviceLoginSupport(target);
  const started = await postOAuth<DeviceAuthorizationResponse>(target, "/oauth/device_authorization", {
    client_id: FLAMINGO_CLI_CLIENT_ID,
    scope: [...FLAMINGO_MCP_SCOPES, ...FLAMINGO_ADMIN_SCOPES].join(" "),
    device_name: deviceName,
  });
  const pending: PendingDeviceLogin = {
    deviceCode: started.device_code,
    userCode: started.user_code,
    verificationUrl: started.verification_uri,
    verificationUrlComplete: started.verification_uri_complete,
    expiresAt: new Date(Date.now() + started.expires_in * 1000).toISOString(),
    intervalSeconds: started.interval,
  };
  await target.store.update(target.mcpUrl, (current) => ({ ...current, pendingDeviceLogin: pending }));
  return pending;
}

/**
 * Wait until the user decides, then store the tokens. The credential store is locked only to write,
 * and the previous sign-in keeps working until then.
 */
export async function finishDeviceLogin(
  target: DeviceLoginTarget,
  pending: PendingDeviceLogin,
  signal?: AbortSignal,
): Promise<void> {
  let intervalSeconds = pending.intervalSeconds;
  for (;;) {
    try {
      const tokens = await postOAuth<DeviceLoginTokenResponse>(
        target,
        "/oauth/token",
        { grant_type: DEVICE_CODE_GRANT_TYPE, client_id: FLAMINGO_CLI_CLIENT_ID, device_code: pending.deviceCode },
        signal,
      );
      await target.store.update(target.mcpUrl, () => ({ tokens, deviceLogin: true }));
      return;
    } catch (err) {
      signal?.throwIfAborted();
      const oauthError = err instanceof FlamingoError ? err.details.oauthError : undefined;
      if (oauthError === "slow_down") intervalSeconds += SLOW_DOWN_SECONDS;
      const expired = Date.parse(pending.expiresAt) <= Date.now();
      if (expired || !worthRetrying(err)) {
        await target.store.update(target.mcpUrl, ({ pendingDeviceLogin: _, ...current }) => current);
        throw err;
      }
    }
    await delay(intervalSeconds * 1000, undefined, { signal });
  }
}

/** Replace the stored tokens with fresh ones. The caller holds the store's lock. */
export async function refreshDeviceLogin(target: DeviceLoginTarget, refreshToken: string): Promise<void> {
  const tokens = await postOAuth<DeviceLoginTokenResponse>(target, "/oauth/token", {
    grant_type: "refresh_token",
    client_id: FLAMINGO_CLI_CLIENT_ID,
    refresh_token: refreshToken,
  }).catch((err: unknown) => {
    if (worthRetrying(err)) throw err;
    throw new FlamingoError("UNAUTHENTICATED", `Your sign-in to ${target.mcpUrl} has expired or was revoked.`, {
      hint: `Run 'npx @semistrict/flamingo login --device${loginServerFlag(target.mcpUrl)}'.`,
      cause: err,
    });
  });
  await target.store.update(target.mcpUrl, (current) => ({ ...current, tokens }));
}

/** Sign this device out on the server. */
export async function revokeDeviceLogin(target: DeviceLoginTarget, refreshToken: string): Promise<void> {
  await postOAuth(target, "/oauth/revoke", { client_id: FLAMINGO_CLI_CLIENT_ID, token: refreshToken });
}

/** Whether trying again may help: a retryable error, or no answer from the server at all. */
function worthRetrying(err: unknown): boolean {
  return !(err instanceof FlamingoError) || err.retryable || err.status >= 500;
}

async function requireDeviceLoginSupport({ mcpUrl, fetch: fetchImpl = fetch }: DeviceLoginTarget): Promise<void> {
  const res = await fetchImpl(new URL("/.well-known/oauth-authorization-server", mcpUrl), {
    headers: { Accept: "application/json" },
  });
  const metadata = (await res.json().catch(() => null)) as { device_authorization_endpoint?: string } | null;
  if (res.ok && metadata?.device_authorization_endpoint) return;
  throw new FlamingoError("INVALID_QUERY", `${new URL(mcpUrl).origin} does not support device login.`, {
    hint: "Check --server. An older Flamingo server must be updated first; until then, run 'login' on a machine with a browser.",
  });
}

async function postOAuth<T>(
  { mcpUrl, fetch: fetchImpl = fetch }: DeviceLoginTarget,
  path: string,
  params: Record<string, string>,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetchImpl(new URL(path, mcpUrl), {
    method: "POST",
    headers: { Accept: "application/json" },
    body: new URLSearchParams(params),
    signal,
  });
  if (!res.ok) throw await errorFromResponse(res);
  return (await res.json()) as T;
}
