import { runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createId,
  DEVICE_CODE_GRANT_TYPE,
  doNames,
  FLAMINGO_CLI_CLIENT_ID,
  type DeviceAuthorizationResponse,
  type DeviceLoginTokenResponse,
} from "@flamingo/protocol";
import type { Env } from "../src/env.ts";
import { formatUserCode, generateUserCode, parseUserCode } from "../src/device-codes.ts";
import { handleWorkerApiRequest } from "../src/worker-api.ts";
import { env } from "./env.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";

const PLATFORM_SECRET = "device-login-test-platform-secret-0123456789";
const EXECUTION_CONTEXT = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const SCOPE = "org:read data:read data:write org:manage connections:manage *";

type Send = (path: string, init?: RequestInit) => Promise<Response>;
type ErrorBody = { error: { code: string; details: { oauthError?: string } } };

/** The Worker as deployed for tests, with Bouncer. */
const withBouncer: Send = (path, init) => SELF.fetch(`${APP_ORIGIN}${path}`, init);

/** The Worker of a deployment that has never heard of Bouncer. */
const withoutBouncer: Send = async (path, init) => {
  const bindings = { ...env, BOUNCER_ORIGIN_SEED: undefined, PLATFORM_ADMIN_SECRET: PLATFORM_SECRET } as Env;
  const res = await handleWorkerApiRequest(new Request(`${APP_ORIGIN}${path}`, init), bindings, EXECUTION_CONTEXT);
  return res ?? new Response(null, { status: 404 });
};

const post = (send: Send, path: string, params: Record<string, string>, headers: Record<string, string> = {}) =>
  send(path, { method: "POST", headers, body: new URLSearchParams(params) });

const token = (send: Send, params: Record<string, string>) =>
  post(send, "/oauth/token", { client_id: FLAMINGO_CLI_CLIENT_ID, ...params });

async function start(send: Send, params: Record<string, string> = {}): Promise<DeviceAuthorizationResponse> {
  const res = await post(send, "/oauth/device_authorization", {
    client_id: FLAMINGO_CLI_CLIENT_ID,
    scope: SCOPE,
    device_name: "Claude Code on build-box",
    ...params,
  });
  expect(res.status).toBe(200);
  return res.json();
}

const redeem = (send: Send, login: DeviceAuthorizationResponse) =>
  token(send, { grant_type: DEVICE_CODE_GRANT_TYPE, device_code: login.device_code });

const refresh = (send: Send, refreshToken: string) =>
  token(send, { grant_type: "refresh_token", refresh_token: refreshToken });

async function oauthError(res: Response): Promise<string | undefined> {
  expect(res.ok).toBe(false);
  return ((await res.json()) as ErrorBody).error.details.oauthError;
}

const listTools = (send: Send, accessToken: string) =>
  send("/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });

/** An organization made without Bouncer, and an API key of a member of it. */
async function member(roles: string[], scopes: string[]) {
  const orgId = createId("org");
  const userId = createId("user");
  const org = env.ORG_DO.getByName(doNames.org(orgId));
  await org.initOrg({ orgId, name: "Device Login Org", opsLimit: 1_000 });
  await env.USER_DO.getByName(doNames.user(userId)).upsertUser({ userId, displayName: "Dana" });
  await env.MEMBER_DO.getByName(doNames.member(orgId, userId)).upsertMember({
    orgId, principalId: userId, principalType: "user", roles, dbGrants: ["*"],
  });
  const { apiKey } = await org.issueApiKey({ principalId: userId, principalType: "user", scopes });
  return { orgId, userId, org, apiKey };
}

async function signIn(send: Send, apiKey: string): Promise<DeviceLoginTokenResponse> {
  const login = await start(send);
  const approval = await post(send, "/oauth/device", { user_code: login.user_code, action: "approve", user_token: apiKey });
  expect(approval.status, await approval.clone().text()).toBe(200);
  const res = await redeem(send, login);
  expect(res.status).toBe(200);
  return res.json();
}

describe("user codes", () => {
  it("reads a code however a person types it", () => {
    const code = generateUserCode();
    expect(parseUserCode(formatUserCode(code))).toBe(code);
    expect(parseUserCode(` ${formatUserCode(code).toLowerCase().replace("-", " ")} `)).toBe(code);
    expect(parseUserCode("AEIO-U123")).toBeNull();
    expect(parseUserCode(code.slice(1))).toBeNull();
  });
});

describe("device login without Bouncer", () => {
  it("signs in from bootstrap to /mcp, refresh and sign-out on Flamingo's own codes and tokens", async () => {
    const bootstrap = await withoutBouncer("/_admin/bootstrap", {
      method: "POST",
      headers: { "X-Flamingo-Platform-Secret": PLATFORM_SECRET, "Content-Type": "application/json" },
      body: JSON.stringify({ orgName: "No Bouncer Inc", ownerName: "Dana" }),
    });
    expect(bootstrap.status).toBe(201);
    const { orgId, ownerApiKey } = (await bootstrap.json()) as { orgId: string; ownerApiKey: string };

    const metadata = (await (await withoutBouncer("/.well-known/oauth-authorization-server")).json()) as Record<string, unknown>;
    expect(metadata.device_authorization_endpoint).toBe(`${APP_ORIGIN}/oauth/device_authorization`);

    const login = await start(withoutBouncer);
    expect(login.user_code).toMatch(/^[B-Z]{4}-[B-Z]{4}$/);
    expect(login.verification_uri_complete).toBe(`${APP_ORIGIN}/device?user_code=${login.user_code}`);
    expect(await oauthError(await redeem(withoutBouncer, login))).toBe("authorization_pending");
    expect(await oauthError(await redeem(withoutBouncer, login))).toBe("slow_down");

    const approval = await post(withoutBouncer, "/oauth/device", {
      user_code: login.user_code, action: "approve", user_token: ownerApiKey,
    });
    expect(await approval.json()).toEqual({ status: "approved" });

    const tokens = (await (await redeem(withoutBouncer, login)).json()) as DeviceLoginTokenResponse;
    expect(tokens.access_token).toMatch(new RegExp(`^flgo_${orgId}_`));
    // Only scopes a device may have: never the wildcard or connection management.
    expect(tokens.scope.split(" ").sort()).toEqual(["data:read", "data:write", "org:manage", "org:read"]);
    expect(await oauthError(await redeem(withoutBouncer, login))).toBe("expired_token");

    const tools = await listTools(withoutBouncer, tokens.access_token);
    expect(tools.status).toBe(200);
    expect(await tools.text()).toContain('"name":"org_inspect"');

    const refreshed = (await (await refresh(withoutBouncer, tokens.refresh_token)).json()) as DeviceLoginTokenResponse;
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);
    expect((await listTools(withoutBouncer, refreshed.access_token)).status).toBe(200);

    expect((await post(withoutBouncer, "/oauth/revoke", { token: refreshed.refresh_token })).status).toBe(200);
    expect((await listTools(withoutBouncer, refreshed.access_token)).status).toBe(401);
    expect(await oauthError(await refresh(withoutBouncer, refreshed.refresh_token))).toBe("invalid_grant");
  });
});

describe("approving a device", () => {
  it("grants no more than the approver holds, and names them in the token and the audit log", async () => {
    const { org, orgId, userId, apiKey } = await member(["member"], ["data:read", "org:manage"]);
    const tokens = await signIn(withBouncer, apiKey);
    // org:manage needs the admin role, whatever the key says.
    expect(tokens.scope).toBe("data:read");
    expect(await org.verifyOAuthToken(tokens.access_token)).toMatchObject({
      orgId, principalId: userId, principalType: "user", principalName: "Dana",
    });
    await runInDurableObject(org, (_instance, state) => {
      const row = state.storage.sql
        .exec<{ resource_name: string }>("SELECT resource_name FROM _audit_log WHERE action = 'device_login.create'")
        .one();
      expect(row.resource_name).toBe("Claude Code on build-box");
    });
  });

  it("refuses approvers without any requested scope, agents, and access tokens", async () => {
    const { org, apiKey } = await member(["admin"], ["billing:read"]);
    const agent = await org.registerAgent({ name: "bot", kind: "runtime", scopes: ["*"] });
    const agentKey = await org.issueApiKey({ principalId: agent.agentId, principalType: "agent", scopes: ["*"] });
    const access = await org.issueUserOAuthToken({ userId: createId("user"), scopes: ["data:read"] });

    const login = await start(withBouncer);
    for (const credential of [apiKey, agentKey.apiKey, access.access_token]) {
      const res = await post(withBouncer, "/oauth/device", {
        user_code: login.user_code, action: "approve", user_token: credential,
      });
      expect(res.status, credential.slice(0, 5)).toBe(403);
    }
    expect((await post(withBouncer, "/oauth/device", { user_code: login.user_code, action: "approve" })).status).toBe(401);
    expect(await oauthError(await redeem(withBouncer, login))).toBe("authorization_pending");
  });

  it("tells the device when the user refuses, and accepts no second decision", async () => {
    const { apiKey } = await member(["member"], ["*"]);
    const login = await start(withBouncer);
    const decide = (action: string) =>
      post(withBouncer, "/oauth/device", { user_code: login.user_code, action, user_token: apiKey });
    expect(await (await decide("deny")).json()).toEqual({ status: "denied" });
    expect((await decide("approve")).status).toBe(404);
    expect(await oauthError(await redeem(withBouncer, login))).toBe("access_denied");
    expect(await oauthError(await redeem(withBouncer, login))).toBe("expired_token");
  });

  it("cannot be redeemed with the user code alone", async () => {
    const login = await start(withBouncer);
    const guess = { ...login, device_code: login.device_code.replace(/[a-f0-9]{64}$/, "0".repeat(64)) };
    expect(await oauthError(await redeem(withBouncer, guess))).toBe("expired_token");
    expect(await oauthError(await redeem(withBouncer, login))).toBe("authorization_pending");
  });

  it("erases a code that nobody approved, and one that never existed", async () => {
    const login = await start(withBouncer);
    const code = env.USER_DO.getByName(doNames.deviceCode(parseUserCode(login.user_code)!));
    expect(await code.pendingDeviceCode()).not.toBeNull();
    expect(await runDurableObjectAlarm(code)).toBe(true);
    expect(await oauthError(await redeem(withBouncer, login))).toBe("expired_token");

    const mistyped = env.USER_DO.getByName(doNames.deviceCode(generateUserCode()));
    expect(await mistyped.pendingDeviceCode()).toBeNull();
    const invented = env.USER_DO.getByName(doNames.deviceCode(generateUserCode()));
    expect(await invented.redeemDeviceCode("0".repeat(64))).toEqual({ status: "unknown" });
    for (const stub of [code, mistyped, invented]) {
      await runInDurableObject(stub, (_instance, state) => {
        const tables = state.storage.sql
          .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('_user_meta', '_org_links')")
          .toArray();
        expect(tables).toEqual([]);
      });
    }
  });

  it("only serves the CLI, and needs a scope it knows", async () => {
    const other = await post(withBouncer, "/oauth/device_authorization", { client_id: "someone-else" });
    expect(other.status).toBe(400);
    const unknown = await post(withBouncer, "/oauth/device_authorization", {
      client_id: FLAMINGO_CLI_CLIENT_ID, scope: "openid *",
    });
    expect(unknown.status).toBe(400);
  });
});

describe("approving a device from the browser", () => {
  beforeEach(() => fakeBouncer.reset());

  it("shows the request to the signed-in user and accepts their approval from this origin only", async () => {
    const restore = fakeBouncer.install();
    try {
      const cookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_device_browser", name: "Alice Browser", org_id: "org_device_browser", org_name: "Browser Org",
          role: "member", roles: ["member"],
        }),
      });
      const login = await start(withBouncer);

      const page = await withBouncer(`/device?user_code=${login.user_code}`, { headers: { Cookie: cookie } });
      expect(page.status).toBe(200);
      expect(page.headers.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");
      const html = await page.text();
      for (const text of [login.user_code, "Claude Code on build-box", "Alice Browser", "Browser Org"]) {
        expect(html).toContain(text);
      }
      const signedOut = await (await withBouncer(`/device?user_code=${login.user_code}`)).text();
      expect(signedOut).toContain(`/auth/login?return_to=${encodeURIComponent(`/device?user_code=${login.user_code}`)}`);

      const approve = (headers: Record<string, string>) =>
        post(withBouncer, "/oauth/device", { user_code: login.user_code, action: "approve" }, { Cookie: cookie, ...headers });
      expect((await approve({ Origin: "https://evil.example" })).status).toBe(403);
      expect((await approve({})).status).toBe(403);
      expect((await approve({ Origin: APP_ORIGIN })).status).toBe(200);

      const tokens = (await (await redeem(withBouncer, login)).json()) as DeviceLoginTokenResponse;
      expect(tokens.scope.split(" ").sort()).toEqual(["data:read", "data:write", "org:read"]);
      expect((await listTools(withBouncer, tokens.access_token)).status).toBe(200);
    } finally {
      restore();
    }
  });

  it("does not let a temporary workspace sign in other devices", async () => {
    const restore = fakeBouncer.install();
    try {
      const cookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_device_temp", org_id: "org_device_temp", org_name: "Temp", role: "admin", roles: ["admin"],
          temporary: true, temporary_expires_at: Math.floor(Date.now() / 1000) + 3600,
        }),
      });
      const login = await start(withBouncer);
      const res = await post(
        withBouncer, "/oauth/device", { user_code: login.user_code, action: "approve" }, { Cookie: cookie, Origin: APP_ORIGIN },
      );
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("temporary workspace");
    } finally {
      restore();
    }
  });
});

describe("refreshing a device login", () => {
  it("accepts a retry after a lost response, but ends the login when an old token is reused", async () => {
    const { org, apiKey } = await member(["member"], ["*"]);
    const first = await signIn(withBouncer, apiKey);
    expect((await refresh(withBouncer, first.refresh_token)).status).toBe(200);
    const retried = (await (await refresh(withBouncer, first.refresh_token)).json()) as DeviceLoginTokenResponse;
    expect((await listTools(withBouncer, retried.access_token)).status).toBe(200);

    // Once the retry window has passed, the first token can only be a stolen or copied one.
    await runInDurableObject(org, (_instance, state) => {
      state.storage.sql.exec("UPDATE _device_logins SET refreshed_at = refreshed_at - 61000");
    });
    expect(await oauthError(await refresh(withBouncer, first.refresh_token))).toBe("invalid_grant");
    expect(await oauthError(await refresh(withBouncer, retried.refresh_token))).toBe("invalid_grant");
    expect((await listTools(withBouncer, retried.access_token)).status).toBe(401);
  });

  it("survives invented tokens for its id, which the audit log shows", async () => {
    const { apiKey } = await member(["member"], ["*"]);
    const tokens = await signIn(withBouncer, apiKey);
    const invented = tokens.refresh_token.replace(/[a-f0-9]{64}$/, "0".repeat(64));
    expect(await oauthError(await refresh(withBouncer, invented))).toBe("invalid_grant");
    expect((await listTools(withBouncer, tokens.access_token)).status).toBe(200);

    // A token from several refreshes ago is no invention: someone copied it.
    let latest = tokens;
    for (let i = 0; i < 3; i++) latest = (await (await refresh(withBouncer, latest.refresh_token)).json()) as DeviceLoginTokenResponse;
    expect(await oauthError(await refresh(withBouncer, tokens.refresh_token))).toBe("invalid_grant");
    expect((await listTools(withBouncer, latest.access_token)).status).toBe(401);
  });

  it("keeps logins from before token families working, and starts one at their next refresh", async () => {
    const { org, apiKey } = await member(["member"], ["*"]);
    const tokens = await signIn(withBouncer, apiKey);
    const family = () =>
      runInDurableObject(org, (_instance, state) =>
        state.storage.sql.exec<{ family_hash: string | null }>("SELECT family_hash FROM _device_logins").one().family_hash,
      );
    const recorded = await family();
    await runInDurableObject(org, (_instance, state) => {
      state.storage.sql.exec("UPDATE _device_logins SET family_hash = NULL");
    });
    expect((await refresh(withBouncer, tokens.refresh_token)).status).toBe(200);
    expect(await family()).toBe(recorded);
  });

  it("ends 90 days after approval, however often it was refreshed", async () => {
    const { org, apiKey } = await member(["member"], ["*"]);
    const tokens = await signIn(withBouncer, apiKey);
    const ninetyDays = 90 * 24 * 60 * 60 * 1000;
    const expiry = () =>
      runInDurableObject(org, (_instance, state) =>
        state.storage.sql.exec<{ expires_at: number }>("SELECT expires_at FROM _device_logins").one().expires_at,
      );
    const expiresAt = await expiry();
    expect(Math.abs(expiresAt - Date.now() - ninetyDays)).toBeLessThan(60_000);
    const refreshed = (await (await refresh(withBouncer, tokens.refresh_token)).json()) as DeviceLoginTokenResponse;
    expect(await expiry()).toBe(expiresAt);

    await runInDurableObject(org, (_instance, state) => {
      state.storage.sql.exec("UPDATE _device_logins SET expires_at = ?", Date.now() - 1);
    });
    expect(await oauthError(await refresh(withBouncer, refreshed.refresh_token))).toBe("invalid_grant");
  });

  it("rejects refresh tokens of organizations that do not exist", async () => {
    const res = await refresh(withBouncer, `flgr_${createId("org")}_${createId("deviceLogin")}_${"0".repeat(64)}`);
    expect(await oauthError(res)).toBe("invalid_grant");
  });
});
