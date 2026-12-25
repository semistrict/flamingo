import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEVICE_CODE_GRANT_TYPE,
  doNames,
  FLAMINGO_CLI_CLIENT_ID,
  type DeviceAuthorizationResponse,
  type DeviceLoginTokenResponse,
} from "@flamingo/protocol";
import type { Env } from "../src/env.ts";
import { resolveAuthContext } from "../src/auth.ts";
import { deriveOrgId, deriveUserId } from "../src/identity-ids.ts";
import { sealJson } from "../src/sealed.ts";
import {
  clearOidcDiscoveryCache,
  getPublicSignInInfo,
  getSignInProvider,
  provisionOidcIdentity,
} from "../src/sign-in/index.ts";
import { clearProvisionedMembers } from "../src/sign-in/provision-member.ts";
import { clearOrgSlugCache, resolveOrgIdBySlug } from "../src/sites/routing.ts";
import { handleWorkerApiRequest } from "../src/worker-api.ts";
import { env } from "./env.ts";
import { APP_ORIGIN, BOUNCER_ISSUER, fakeBouncer } from "./fake-bouncer.ts";
import { deployTestSiteHttp } from "./git-site-helper.ts";
import {
  FakeOidcProvider,
  fakeOidc,
  OIDC_CLI_CLIENT_ID,
  OIDC_CLIENT_ID,
  OIDC_ISSUER,
  OIDC_SESSION_COOKIE,
  oidcSessionCookieFrom,
} from "./fake-oidc.ts";

const EXECUTION_CONTEXT = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

function makeOidcEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    // Zero BOUNCER_* variables configured.
    BOUNCER_ORIGIN_SEED: undefined,
    BOUNCER_ISSUER: undefined,
    BOUNCER_ORGS: undefined,
    BOUNCER_WAITLIST: undefined,
    BOUNCER_TEMPORARY_ACCOUNTS: undefined,
    PUBLIC_ORIGIN: APP_ORIGIN,
    SITE_SUBDOMAIN_BASE: "flamingo.test",
    SIGN_IN_PROVIDER: "oidc",
    OIDC_NAME: "LangSmith",
    OIDC_ISSUER,
    OIDC_CLIENT_ID,
    OIDC_CLI_CLIENT_ID,
    OIDC_MCP_CLIENT_IDS: "*",
    OIDC_MCP_SCOPES: "openid offline_access",
    OIDC_CLAIMS: JSON.stringify({
      idToken: { orgId: "ls_org_id", orgName: "ls_org_name" },
      accessToken: { orgId: "organization_id" },
    }),
    ...overrides,
  } as Env;
}

async function send(oidcEnv: Env, pathOrUrl: string, init?: RequestInit): Promise<Response> {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${APP_ORIGIN}${pathOrUrl}`;
  const res = await handleWorkerApiRequest(new Request(url, init), oidcEnv, EXECUTION_CONTEXT);
  return res ?? new Response("Not Found", { status: 404 });
}

async function browserSignIn(oidcEnv: Env, returnTo = "/console"): Promise<{ cookie: string; callbackRes: Response }> {
  const loginRes = await send(oidcEnv, `/auth/login?return_to=${encodeURIComponent(returnTo)}`);
  expect(loginRes.status).toBe(302);
  const authUrl = new URL(loginRes.headers.get("Location")!);
  expect(authUrl.origin).toBe(OIDC_ISSUER);
  expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
  expect(authUrl.searchParams.get("client_id")).toBe(OIDC_CLIENT_ID);

  const txCookie = loginRes.headers.getSetCookie()[0]!.split(";")[0]!;
  const state = authUrl.searchParams.get("state")!;
  const code = fakeOidc.issueAuthCode(authUrl);

  const callbackRes = await send(
    oidcEnv,
    `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
    { headers: { Cookie: txCookie } },
  );
  const cookie = oidcSessionCookieFrom(callbackRes);
  if (!cookie) {
    throw new Error(`OIDC browser sign-in failed: ${callbackRes.status} ${await callbackRes.text()}`);
  }
  return { cookie, callbackRes };
}

describe("pluggable OIDC sign-in (zero BOUNCER_* config)", () => {
  let restoreFetch: () => void;

  beforeEach(() => {
    fakeOidc.reset();
    clearOidcDiscoveryCache();
    clearProvisionedMembers();
    clearOrgSlugCache();
    restoreFetch = fakeOidc.install();
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreFetch();
  });

  it("advertises provider metadata, flamingo_client_id, scopes, and capabilities without Bouncer", async () => {
    const oidcEnv = makeOidcEnv();
    const info = getPublicSignInInfo(oidcEnv);
    expect(info).toEqual({
      id: "oidc",
      name: "LangSmith",
      issuer: OIDC_ISSUER,
      configured: true,
      capabilities: {
        manageOrgs: false,
        manageClients: false,
        temporaryAccounts: false,
        impersonation: false,
      },
    });

    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await send(oidcEnv, path);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        resource: `${APP_ORIGIN}/mcp`,
        authorization_servers: [OIDC_ISSUER],
        bearer_methods_supported: ["header"],
        scopes_supported: ["openid", "offline_access"],
        flamingo_client_id: OIDC_CLI_CLIENT_ID,
      });
    }

    // Bouncer-only management endpoints fail clearly with 403 FORBIDDEN_SCOPE (never 500 BOUNCER_ORIGIN_SEED).
    const { cookie } = await browserSignIn(oidcEnv);
    for (const [method, path, body] of [
      ["POST", "/api/console/orgs", JSON.stringify({ name: "Other" })],
      ["POST", "/api/console/agents", JSON.stringify({ name: "bot" })],
      ["POST", "/auth/temporary", "{}"],
      ["POST", "/auth/switch-org", JSON.stringify({ organization_id: "x" })],
    ] as const) {
      const res = await send(oidcEnv, path, {
        method,
        headers: {
          Cookie: cookie,
          Origin: APP_ORIGIN,
          "Content-Type": "application/json",
        },
        body,
      });
      expect(res.status, `${method} ${path}`).toBe(403);
      const envelope = (await res.json()) as { error: { code: string } };
      expect(envelope.error.code).toBe("FORBIDDEN_SCOPE");
    }
  });

  it("completes browser sign-in with PKCE, preserves deterministic IDs, refreshes, and logs out", async () => {
    const oidcEnv = makeOidcEnv();
    const expectedUid = await deriveUserId(OIDC_ISSUER, "ls_user_1");
    const expectedOrgId = await deriveOrgId(OIDC_ISSUER, "org|ls_org_acme");

    const { cookie, callbackRes } = await browserSignIn(oidcEnv, "/console/sites");
    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get("Location")).toBe("/console/sites");

    // /auth/me resolves the provisioned identity and org.
    const meRes = await send(oidcEnv, "/auth/me", { headers: { Cookie: cookie } });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as {
      authenticated: boolean;
      user: { id: string; bouncerSub: string; issuer: string; name: string; orgName: string; roles: string[] };
      org: { orgId: string; name: string; orgSlug: string | null };
    };
    expect(me.authenticated).toBe(true);
    expect(me.user.id).toBe(expectedUid);
    expect(me.user.bouncerSub).toBe("ls_user_1");
    expect(me.user.issuer).toBe(OIDC_ISSUER);
    expect(me.user.name).toBe("Ada Lovelace");
    expect(me.org.orgId).toBe(expectedOrgId);
    expect(me.org.name).toBe("Acme Engineering");
    expect(me.org.orgSlug).toBe("acme-engineering");

    // Advancing past the 5-minute refresh threshold rotates the session cookie.
    vi.useFakeTimers({ now: Date.now() + 56 * 60 * 1000, toFake: ["Date"] });
    const sessionRes = await send(oidcEnv, "/auth/session", { headers: { Cookie: cookie } });
    expect(sessionRes.status).toBe(200);
    const refreshedCookie = oidcSessionCookieFrom(sessionRes);
    expect(refreshedCookie).not.toBeNull();
    expect(refreshedCookie).not.toBe(cookie);
    expect(fakeOidc.tokenRequests.filter((p) => p.get("grant_type") === "refresh_token")).toHaveLength(1);

    // Logout clears the session cookie.
    const logoutRes = await send(oidcEnv, "/auth/logout", { headers: { Cookie: refreshedCookie! } });
    expect(logoutRes.status).toBe(302);
    expect(logoutRes.headers.get("Location")).toBe("/");
    expect(logoutRes.headers.getSetCookie().some((c) => c.includes("Max-Age=0"))).toBe(true);
  });

  it("renders a dedicated error page on failed sign-in instead of redirecting to return_to?error=...", async () => {
    const oidcEnv = makeOidcEnv({ OIDC_ALLOWED_ORGS: "ls_org_allowed_only" });

    // Provider error on callback renders a dedicated 400 error page (never 302 to return_to).
    const loginRes = await send(oidcEnv, "/auth/login?return_to=/s/acme-engineering/app/");
    const txCookie = loginRes.headers.getSetCookie()[0]!.split(";")[0]!;
    const providerErrRes = await send(
      oidcEnv,
      "/auth/callback?error=access_denied&error_description=User+cancelled",
      { headers: { Cookie: txCookie } },
    );
    expect(providerErrRes.status).toBe(400);
    expect(providerErrRes.headers.get("Location")).toBeNull();
    expect(providerErrRes.headers.get("Content-Type")).toContain("text/html");
    const errHtml = await providerErrRes.text();
    expect(errHtml).toContain("Sign-in failed");
    expect(errHtml).toContain("User cancelled");
    expect(errHtml).toContain("prompt=login");

    // Org not in OIDC_ALLOWED_ORGS renders a dedicated 403 error page (no redirect loop).
    const loginRes2 = await send(oidcEnv, "/auth/login?return_to=/console");
    const authUrl2 = new URL(loginRes2.headers.get("Location")!);
    const txCookie2 = loginRes2.headers.getSetCookie()[0]!.split(";")[0]!;
    const code2 = fakeOidc.issueAuthCode(authUrl2);
    const deniedOrgRes = await send(
      oidcEnv,
      `/auth/callback?code=${encodeURIComponent(code2)}&state=${encodeURIComponent(authUrl2.searchParams.get("state")!)}`,
      { headers: { Cookie: txCookie2 } },
    );
    expect(deniedOrgRes.status).toBe(403);
    expect(deniedOrgRes.headers.get("Location")).toBeNull();
    expect(await deniedOrgRes.text()).toContain("not authorized");
  });

  it("authenticates /mcp bearer JWTs with per-token claim mapping, allowlists, and preserves browser displayName", async () => {
    const oidcEnv = makeOidcEnv({
      OIDC_ALLOWED_ORGS: "ls_org_acme",
      OIDC_MCP_CLIENT_IDS: OIDC_CLI_CLIENT_ID,
    });
    const expectedUid = await deriveUserId(OIDC_ISSUER, "ls_user_1");
    const expectedOrgId = await deriveOrgId(OIDC_ISSUER, "org|ls_org_acme");

    // 1. Browser sign-in stores "Ada Lovelace" in UserDO.
    await browserSignIn(oidcEnv);
    const beforeUser = await env.USER_DO.getByName(doNames.user(expectedUid)).getUser();
    expect(beforeUser?.displayName).toBe("Ada Lovelace");

    // 2. Access token has `organization_id` (different claim from ID token's `ls_org_id`) and NO `name`.
    const validToken = await fakeOidc.signAccessToken({
      sub: "ls_user_1",
      organization_id: "ls_org_acme",
      azp: OIDC_CLI_CLIENT_ID,
    });
    const mcpRes = await send(oidcEnv, "/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${validToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(mcpRes.status).toBe(200);

    // Display name stored during browser sign-in MUST NOT be erased by the nameless access token.
    const afterUser = await env.USER_DO.getByName(doNames.user(expectedUid)).getUser();
    expect(afterUser?.displayName).toBe("Ada Lovelace");

    // /auth/me with bearer resolves the exact same orgId and userId.
    const meRes = await send(oidcEnv, "/auth/me", {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    expect(meRes.status).toBe(200);
    expect(((await meRes.json()) as { org: { orgId: string } }).org.orgId).toBe(expectedOrgId);

    // 3. Disallowed client_id / azp is rejected.
    const wrongClientToken = await fakeOidc.signAccessToken({
      sub: "ls_user_1",
      organization_id: "ls_org_acme",
      azp: "other-untrusted-client",
    });
    const wrongClientRes = await send(oidcEnv, "/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${wrongClientToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(wrongClientRes.status).toBe(401);

    // 4. Disallowed org is rejected.
    const wrongOrgToken = await fakeOidc.signAccessToken({
      sub: "ls_user_1",
      organization_id: "ls_org_other",
      azp: OIDC_CLI_CLIENT_ID,
    });
    const wrongOrgRes = await send(oidcEnv, "/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${wrongOrgToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(wrongOrgRes.status).toBe(403);

    // 5. Wrong audience is rejected on /mcp.
    const wrongAudToken = await fakeOidc.signAccessToken({
      sub: "ls_user_1",
      organization_id: "ls_org_acme",
      azp: OIDC_CLI_CLIENT_ID,
      aud: "https://other.example/mcp",
    });
    const wrongAudRes = await send(oidcEnv, "/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${wrongAudToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(wrongAudRes.status).toBe(401);
  });

  it("redirects signed-out visitors to /auth/login and serves /s/<org>/<app> and subdomain sites without Bouncer", async () => {
    const oidcEnv = makeOidcEnv();
    const { cookie } = await browserSignIn(oidcEnv);
    const orgId = await deriveOrgId(OIDC_ISSUER, "org|ls_org_acme");
    const uid = await deriveUserId(OIDC_ISSUER, "ls_user_1");

    const site = await env.ORG_DO.getByName(doNames.org(orgId)).createDatabase({
      name: "Status Board",
      ownerId: uid,
      slug: "status-board",
    });

    // Deploy a simple hosted page via Git helper using an API key for this org.
    const { apiKey } = await env.ORG_DO.getByName(doNames.org(orgId)).issueApiKey({
      principalId: uid,
      principalType: "user",
      scopes: ["*"],
    });
    await deployTestSiteHttp(
      (input, init) => send(oidcEnv, typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url, init),
      {
        origin: APP_ORIGIN,
        orgId,
        databaseId: site.id,
        headers: { Authorization: `Bearer ${apiKey}` },
        files: { "index.html": "<!doctype html><h1>Hello from OIDC site</h1>" },
      },
    );

    // Signed-out HTML visitors at ALL site addresses are redirected to /auth/login?return_to=...
    for (const targetUrl of [
      `${APP_ORIGIN}/sites/${orgId}/${site.id}/`,
      `${APP_ORIGIN}/s/acme-engineering/status-board/`,
      "https://acme-engineering.flamingo.test/status-board/",
    ]) {
      const signedOut = await send(oidcEnv, targetUrl, {
        headers: { Accept: "text/html" },
      });
      expect(signedOut.status, targetUrl).toBe(302);
      const location = new URL(signedOut.headers.get("Location")!);
      expect(location.origin).toBe(APP_ORIGIN);
      expect(location.pathname).toBe("/auth/login");
      expect(location.searchParams.get("return_to")).toBeTruthy();
    }

    // Signed-in visitor gets 200 HTML shell at /s/<org>/<app>/ AND subdomain without any Bouncer config!
    clearOrgSlugCache();
    const shortRes = await send(oidcEnv, "/s/acme-engineering/status-board/", {
      headers: { Cookie: cookie, Accept: "text/html" },
    });
    expect(shortRes.status).toBe(200);
    expect(await shortRes.text()).toContain("sandbox");

    const subRes = await send(oidcEnv, "https://acme-engineering.flamingo.test/status-board/", {
      headers: { Cookie: cookie, Accept: "text/html" },
    });
    expect(subRes.status).toBe(200);
  });

  it("revalidates device logins with the OIDC provider, serializes concurrent refreshes, tolerates outages, and ends login on revocation", async () => {
    const oidcEnv = makeOidcEnv();
    const { cookie } = await browserSignIn(oidcEnv);

    // 1. Start device login and approve with the OIDC browser session.
    const startRes = await send(oidcEnv, "/oauth/device_authorization", {
      method: "POST",
      body: new URLSearchParams({
        client_id: FLAMINGO_CLI_CLIENT_ID,
        scope: "org:read data:read data:write",
        device_name: "Laptop CLI",
      }),
    });
    expect(startRes.status).toBe(200);
    const device = (await startRes.json()) as DeviceAuthorizationResponse;

    const approveRes = await send(oidcEnv, "/oauth/device/approve", {
      method: "POST",
      headers: { Cookie: cookie, Origin: APP_ORIGIN },
      body: new URLSearchParams({ user_code: device.user_code }),
    });
    expect(approveRes.status).toBe(200);

    const redeemRes = await send(oidcEnv, "/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: DEVICE_CODE_GRANT_TYPE,
        client_id: FLAMINGO_CLI_CLIENT_ID,
        device_code: device.device_code,
      }),
    });
    expect(redeemRes.status).toBe(200);
    const firstTokens = (await redeemRes.json()) as DeviceLoginTokenResponse;

    const refresh = (refreshToken: string) =>
      send(oidcEnv, "/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: FLAMINGO_CLI_CLIENT_ID,
          refresh_token: refreshToken,
        }),
      });

    // 2. Concurrent refreshes of the same device login MUST run one at a time so the rotating
    //    provider never sees a reused upstream refresh token.
    fakeOidc.refreshDelayMs = 40;
    const [r1, r2] = await Promise.all([refresh(firstTokens.refresh_token), refresh(firstTokens.refresh_token)]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(fakeOidc.refreshReuseViolations).toBe(0);
    const tokensAfterConcurrent = (await r2.json()) as DeviceLoginTokenResponse;
    fakeOidc.refreshDelayMs = 0;

    // 3. Unreachable provider (HTTP 503 or network error) fails the refresh (502 UPSTREAM_UNAVAILABLE)
    //    WITHOUT ending the device login.
    fakeOidc.unreachableMode = "http503";
    const outageRes = await refresh(tokensAfterConcurrent.refresh_token);
    expect(outageRes.status).toBe(502);
    expect(((await outageRes.json()) as { error: { code: string } }).error.code).toBe("UPSTREAM_UNAVAILABLE");

    fakeOidc.unreachableMode = "network";
    const netOutageRes = await refresh(tokensAfterConcurrent.refresh_token);
    expect(netOutageRes.status).toBe(502);
    expect(((await netOutageRes.json()) as { error: { code: string } }).error.code).toBe("UPSTREAM_UNAVAILABLE");

    // Once the provider recovers, the exact same refresh token still works!
    fakeOidc.unreachableMode = null;
    const recoveredRes = await refresh(tokensAfterConcurrent.refresh_token);
    expect(recoveredRes.status).toBe(200);
    const recoveredTokens = (await recoveredRes.json()) as DeviceLoginTokenResponse;

    // Access token works on /mcp before revocation.
    const mcpBefore = await send(oidcEnv, "/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${recoveredTokens.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(mcpBefore.status).toBe(200);

    // 4. User loses access at the provider -> next refresh fails with invalid_grant AND ends the login.
    fakeOidc.revokeSubject("ls_user_1");
    const revokedRes = await refresh(recoveredTokens.refresh_token);
    expect(revokedRes.status).toBe(401);
    const revokedBody = (await revokedRes.json()) as { error: { details: { oauthError?: string } } };
    expect(revokedBody.error.details.oauthError).toBe("invalid_grant");

    // Previously minted flgo_ access token is now revoked as well.
    const mcpAfter = await send(oidcEnv, "/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${recoveredTokens.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(mcpAfter.status).toBe(401);
  });

  it("coordinates rotating grants across concurrent browser tabs and multiple device logins without token reuse", async () => {
    const oidcEnv = makeOidcEnv();
    const { cookie } = await browserSignIn(oidcEnv);

    // 1. Two concurrent browser tabs renew the same cookie near expiry.
    vi.useFakeTimers({ now: Date.now() + 56 * 60 * 1000, toFake: ["Date"] });
    fakeOidc.refreshDelayMs = 40;
    const [tabA, tabB] = await Promise.all([
      send(oidcEnv, "/auth/session", { headers: { Cookie: cookie } }),
      send(oidcEnv, "/auth/session", { headers: { Cookie: cookie } }),
    ]);
    fakeOidc.refreshDelayMs = 0;
    expect(tabA.status).toBe(200);
    expect(tabB.status).toBe(200);
    expect(((await tabA.json()) as { authenticated: boolean }).authenticated).toBe(true);
    expect(((await tabB.json()) as { authenticated: boolean }).authenticated).toBe(true);
    expect(oidcSessionCookieFrom(tabA)).not.toBeNull();
    expect(oidcSessionCookieFrom(tabB)).not.toBeNull();
    expect(tabA.headers.getSetCookie().some((c) => c.includes("Max-Age=0"))).toBe(false);
    expect(tabB.headers.getSetCookie().some((c) => c.includes("Max-Age=0"))).toBe(false);
    expect(fakeOidc.refreshReuseViolations).toBe(0);
    expect(fakeOidc.tokenRequests.filter((p) => p.get("grant_type") === "refresh_token")).toHaveLength(1);

    // A third tab presenting the older cookie version after rotation completes receives the fresh
    // snapshot without triggering a redundant upstream call.
    const tabC = await send(oidcEnv, "/auth/session", { headers: { Cookie: cookie } });
    expect(tabC.status).toBe(200);
    expect(((await tabC.json()) as { authenticated: boolean }).authenticated).toBe(true);
    expect(fakeOidc.tokenRequests.filter((p) => p.get("grant_type") === "refresh_token")).toHaveLength(1);

    const browserCookie = oidcSessionCookieFrom(tabA)!;

    // 2. Browser approves two separate device logins from the same session.
    const approveDevice = async (deviceName: string): Promise<DeviceLoginTokenResponse> => {
      const startRes = await send(oidcEnv, "/oauth/device_authorization", {
        method: "POST",
        body: new URLSearchParams({
          client_id: FLAMINGO_CLI_CLIENT_ID,
          scope: "org:read data:read",
          device_name: deviceName,
        }),
      });
      expect(startRes.status).toBe(200);
      const device = (await startRes.json()) as DeviceAuthorizationResponse;
      const approveRes = await send(oidcEnv, "/oauth/device/approve", {
        method: "POST",
        headers: { Cookie: browserCookie, Origin: APP_ORIGIN },
        body: new URLSearchParams({ user_code: device.user_code }),
      });
      expect(approveRes.status).toBe(200);
      const redeemRes = await send(oidcEnv, "/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: DEVICE_CODE_GRANT_TYPE,
          client_id: FLAMINGO_CLI_CLIENT_ID,
          device_code: device.device_code,
        }),
      });
      expect(redeemRes.status).toBe(200);
      return (await redeemRes.json()) as DeviceLoginTokenResponse;
    };

    const dev1 = await approveDevice("Laptop 1");
    const dev2 = await approveDevice("Laptop 2");

    const refreshDevice = (rt: string) =>
      send(oidcEnv, "/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: FLAMINGO_CLI_CLIENT_ID,
          refresh_token: rt,
        }),
      });

    // CLI 1 refreshes (rotates UserDO grant) -> Browser renews -> CLI 2 refreshes: zero reuse!
    const dev1Refresh = await refreshDevice(dev1.refresh_token);
    expect(dev1Refresh.status).toBe(200);
    const dev1Next = (await dev1Refresh.json()) as DeviceLoginTokenResponse;

    vi.setSystemTime(Date.now() + 56 * 60 * 1000);
    const browserRenew = await send(oidcEnv, "/auth/session", { headers: { Cookie: browserCookie } });
    expect(browserRenew.status).toBe(200);
    expect(((await browserRenew.json()) as { authenticated: boolean }).authenticated).toBe(true);
    const browserCookie2 = oidcSessionCookieFrom(browserRenew) ?? browserCookie;

    const dev2Refresh = await refreshDevice(dev2.refresh_token);
    expect(dev2Refresh.status).toBe(200);
    const dev2Next = (await dev2Refresh.json()) as DeviceLoginTokenResponse;
    expect(fakeOidc.refreshReuseViolations).toBe(0);

    // Upstream revokes the user -> CLI 1, CLI 2, and browser all terminate cleanly.
    fakeOidc.revokeSubject("ls_user_1");
    expect((await refreshDevice(dev1Next.refresh_token)).status).toBe(401);
    expect((await refreshDevice(dev2Next.refresh_token)).status).toBe(401);
    vi.setSystemTime(Date.now() + 56 * 60 * 1000);
    const browserAfterRevoke = await send(oidcEnv, "/auth/session", { headers: { Cookie: browserCookie2 } });
    expect(browserAfterRevoke.status).toBe(200);
    expect(((await browserAfterRevoke.json()) as { authenticated: boolean }).authenticated).toBe(false);
    expect(browserAfterRevoke.headers.getSetCookie().some((c) => c.includes("Max-Age=0"))).toBe(true);
  });

  it("dispatches OIDC ID tokens to verifyIdToken on non-MCP endpoints while rejecting them on /mcp", async () => {
    const oidcEnv = makeOidcEnv();
    const idToken = await fakeOidc.signIdToken({ aud: OIDC_CLIENT_ID });

    // Non-MCP endpoint (e.g. device approval or API call) accepts a valid OIDC ID token.
    const auth = await resolveAuthContext(oidcEnv, { token: idToken, origin: APP_ORIGIN });
    expect(auth.uid).toBe(await deriveUserId(OIDC_ISSUER, "ls_user_1"));
    expect(auth.orgId).toBe(await deriveOrgId(OIDC_ISSUER, "org|ls_org_acme"));

    // /mcp strictly rejects ID tokens.
    const mcpRes = await send(oidcEnv, "/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${idToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(mcpRes.status).toBe(401);
  });

  it("names an organization first seen through a nameless access token, and lists its members", async () => {
    const oidcEnv = makeOidcEnv();
    const claims = { ls_org_id: "ls_org_cli_first", ls_org_name: "CLI First Inc" };
    const accessTokenOf = (sub: string) =>
      fakeOidc.signAccessToken({ sub, organization_id: claims.ls_org_id, azp: OIDC_CLI_CLIENT_ID });
    const callOrgInspect = async (sub: string, section: string) => {
      const res = await send(oidcEnv, "/v1/commands/org_inspect", {
        method: "POST",
        headers: { Authorization: `Bearer ${await accessTokenOf(sub)}`, "Content-Type": "application/json" },
        body: JSON.stringify({ section }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    };

    expect(await callOrgInspect("cli_user_1", "overview")).toMatchObject({ name: "Workspace" });

    // What `flamingo login` does with the ID token of the same sign-in.
    const idToken = await fakeOidc.signIdToken({ aud: OIDC_CLI_CLIENT_ID, sub: "cli_user_1", name: "Cleo", ...claims });
    const me = await send(oidcEnv, "/auth/me", { headers: { Authorization: `Bearer ${idToken}` } });
    expect(await me.json()).toMatchObject({ org: { name: "CLI First Inc", orgSlug: "cli-first-inc" } });

    // Another member's nameless token takes nothing back.
    expect(await callOrgInspect("cli_user_2", "overview")).toMatchObject({ name: "CLI First Inc" });
    const [first, second] = await Promise.all(["cli_user_1", "cli_user_2"].map((sub) => deriveUserId(OIDC_ISSUER, sub)));
    expect(await callOrgInspect("cli_user_2", "members")).toMatchObject({
      count: 2,
      source: "sign_ins",
      members: expect.arrayContaining([
        expect.objectContaining({ userId: first, displayName: "Cleo" }),
        expect.objectContaining({ userId: second, displayName: null }),
      ]),
    });
  });

  it("supports trailing-slash OIDC issuers verbatim across discovery, callback, and /mcp tokens", async () => {
    const trailingIssuer = "https://idp.trailing.test/";
    const trailingProvider = new FakeOidcProvider(trailingIssuer);
    const restoreTrailing = trailingProvider.install();
    try {
      const trailingEnv = makeOidcEnv({ OIDC_ISSUER: trailingIssuer });

      const loginRes = await send(trailingEnv, "/auth/login?return_to=/console");
      expect(loginRes.status).toBe(302);
      const authUrl = new URL(loginRes.headers.get("Location")!);
      expect(authUrl.origin).toBe("https://idp.trailing.test");
      const txCookie = loginRes.headers.getSetCookie()[0]!.split(";")[0]!;
      const code = trailingProvider.issueAuthCode(authUrl);
      const cbRes = await send(
        trailingEnv,
        `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(authUrl.searchParams.get("state")!)}`,
        { headers: { Cookie: txCookie } },
      );
      expect(cbRes.status).toBe(302);
      const cookie = oidcSessionCookieFrom(cbRes);
      expect(cookie).not.toBeNull();

      const meRes = await send(trailingEnv, "/auth/me", { headers: { Cookie: cookie! } });
      expect(meRes.status).toBe(200);
      const me = (await meRes.json()) as { user: { issuer: string; id: string }; org: { orgId: string } };
      expect(me.user.issuer).toBe(trailingIssuer);
      expect(me.user.id).toBe(await deriveUserId(trailingIssuer, "ls_user_1"));

      const accessToken = await trailingProvider.signAccessToken();
      const mcpRes = await send(trailingEnv, "/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(mcpRes.status).toBe(200);
    } finally {
      restoreTrailing();
    }
  });

  it("evicts stale org slug caches when an org renames and another org claims the released slug", async () => {
    const oidcEnv = makeOidcEnv({
      OIDC_CLAIMS: JSON.stringify({
        idToken: { orgId: "ls_org_id", orgName: "ls_org_name", orgSlug: "ls_org_slug" },
        accessToken: { orgId: "organization_id" },
      }),
    });

    // Org A claims "shared-slug" and warms the routing cache.
    fakeOidc.idTokenClaims = {
      sub: "user_a",
      name: "Alice",
      ls_org_id: "org_a",
      ls_org_name: "Org A",
      ls_org_slug: "shared-slug",
      roles: ["admin"],
    };
    await browserSignIn(oidcEnv);
    const orgAId = await deriveOrgId(OIDC_ISSUER, "org|org_a");
    expect(await resolveOrgIdBySlug(oidcEnv, "shared-slug", APP_ORIGIN)).toBe(orgAId);

    // Org A renames its slug to "org-a-new" -> "shared-slug" is released and evicted immediately.
    fakeOidc.idTokenClaims = {
      sub: "user_a",
      name: "Alice",
      ls_org_id: "org_a",
      ls_org_name: "Org A",
      ls_org_slug: "org-a-new",
      roles: ["admin"],
    };
    await browserSignIn(oidcEnv);
    expect(await resolveOrgIdBySlug(oidcEnv, "org-a-new", APP_ORIGIN)).toBe(orgAId);
    expect(await resolveOrgIdBySlug(oidcEnv, "shared-slug", APP_ORIGIN)).toBeNull();

    // Org B now claims "shared-slug" -> immediately resolves to Org B with zero stale cache hit.
    fakeOidc.idTokenClaims = {
      sub: "user_b",
      name: "Bob",
      ls_org_id: "org_b",
      ls_org_name: "Org B",
      ls_org_slug: "shared-slug",
      roles: ["admin"],
    };
    await browserSignIn(oidcEnv);
    const orgBId = await deriveOrgId(OIDC_ISSUER, "org|org_b");
    expect(await resolveOrgIdBySlug(oidcEnv, "shared-slug", APP_ORIGIN)).toBe(orgBId);
  });

  it("preserves Bouncer origin-audience access token fallback when opts.resource is omitted", async () => {
    fakeBouncer.reset();
    const restoreBouncer = fakeBouncer.install();
    try {
      const bouncerEnv: Env = {
        ...env,
        SIGN_IN_PROVIDER: "bouncer",
        BOUNCER_ISSUER,
        PUBLIC_ORIGIN: APP_ORIGIN,
      };
      const originToken = fakeBouncer.signAccessToken({
        sub: "bouncer_origin_user",
        aud: APP_ORIGIN,
        client_id: "bouncer_cli",
        org_id: "bouncer_org_1",
        org_name: "Bouncer Origin Org",
        org_slug: "bouncer-origin",
        roles: ["admin"],
      });
      const auth = await resolveAuthContext(bouncerEnv, {
        token: originToken,
        origin: APP_ORIGIN,
      });
      expect(auth.uid).toBe(await deriveUserId(BOUNCER_ISSUER, "bouncer_origin_user"));
      expect(auth.orgId).toBe(await deriveOrgId(BOUNCER_ISSUER, "org|bouncer_org_1"));
    } finally {
      restoreBouncer();
    }
  });

  it("handles JWKS outages without revoking grants, rejects malformed 200 refresh bodies, and ends device logins on org change", async () => {
    // Use a dedicated issuer so UserDO's JWKS cache is guaranteed cold on the first refresh.
    const outageIssuer = "https://idp.jwks-outage.test";
    const outageProvider = new FakeOidcProvider(outageIssuer);
    const restoreOutage = outageProvider.install();
    try {
      const oidcEnv = makeOidcEnv({
        OIDC_ISSUER: outageIssuer,
        OIDC_ALLOWED_ORGS: "ls_org_acme,ls_org_beta",
      });
      const loginRes = await send(oidcEnv, "/auth/login?return_to=/console");
      expect(loginRes.status).toBe(302);
      const authUrl = new URL(loginRes.headers.get("Location")!);
      const txCookie = loginRes.headers.getSetCookie()[0]!.split(";")[0]!;
      const code = outageProvider.issueAuthCode(authUrl);
      const cbRes = await send(
        oidcEnv,
        `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(authUrl.searchParams.get("state")!)}`,
        { headers: { Cookie: txCookie } },
      );
      const cookie = oidcSessionCookieFrom(cbRes)!;
      expect(cookie).toBeTruthy();

      // Approve a device login bound to ls_org_acme.
      const startRes = await send(oidcEnv, "/oauth/device_authorization", {
        method: "POST",
        body: new URLSearchParams({
          client_id: FLAMINGO_CLI_CLIENT_ID,
          scope: "org:read data:read",
          device_name: "JWKS Test CLI",
        }),
      });
      expect(startRes.status).toBe(200);
      const device = (await startRes.json()) as DeviceAuthorizationResponse;
      expect(
        (
          await send(oidcEnv, "/oauth/device/approve", {
            method: "POST",
            headers: { Cookie: cookie, Origin: APP_ORIGIN },
            body: new URLSearchParams({ user_code: device.user_code }),
          })
        ).status,
      ).toBe(200);
      const redeemRes = await send(oidcEnv, "/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: DEVICE_CODE_GRANT_TYPE,
          client_id: FLAMINGO_CLI_CLIENT_ID,
          device_code: device.device_code,
        }),
      });
      expect(redeemRes.status).toBe(200);
      let deviceRt = ((await redeemRes.json()) as DeviceLoginTokenResponse).refresh_token;

      const refreshDevice = (rt: string) =>
        send(oidcEnv, "/oauth/token", {
          method: "POST",
          body: new URLSearchParams({
            grant_type: "refresh_token",
            client_id: FLAMINGO_CLI_CLIENT_ID,
            refresh_token: rt,
          }),
        });

      // 1. Malformed HTTP 200 refresh bodies ({} or error envelope) must fail with 502 UPSTREAM_UNAVAILABLE,
      //    never extending the session or renewing the device login.
      outageProvider.malformedRefresh200Body = {};
      const empty200Res = await refreshDevice(deviceRt);
      expect(empty200Res.status).toBe(502);
      expect(((await empty200Res.json()) as { error: { code: string } }).error.code).toBe("UPSTREAM_UNAVAILABLE");

      outageProvider.malformedRefresh200Body = { error: "temporarily_unavailable" };
      const err200Res = await refreshDevice(deviceRt);
      expect(err200Res.status).toBe(502);
      expect(((await err200Res.json()) as { error: { code: string } }).error.code).toBe("UPSTREAM_UNAVAILABLE");
      outageProvider.malformedRefresh200Body = null;

      // 2. Cold JWKS cache + JWKS HTTP 503 after token endpoint rotation: must return 502 UPSTREAM_UNAVAILABLE
      //    WITHOUT permanently revoking the shared grant, AND persist the rotated token so recovery succeeds
      //    with zero token-reuse violations.
      outageProvider.jwksOutageMode = "http503";
      const jwksOutageRes = await refreshDevice(deviceRt);
      expect(jwksOutageRes.status).toBe(502);
      expect(((await jwksOutageRes.json()) as { error: { code: string } }).error.code).toBe("UPSTREAM_UNAVAILABLE");

      // Recover JWKS: next refresh must succeed using the persisted rotated refresh token (zero reuse!).
      outageProvider.jwksOutageMode = null;
      const afterJwksRecovery = await refreshDevice(deviceRt);
      expect(afterJwksRecovery.status).toBe(200);
      expect(outageProvider.refreshReuseViolations).toBe(0);
      deviceRt = ((await afterJwksRecovery.json()) as DeviceLoginTokenResponse).refresh_token;

      // 3. Provider moves the user from ls_org_acme to ls_org_beta (both allowed):
      //    the device login bound to ls_org_acme MUST NOT keep renewing in ls_org_acme.
      outageProvider.idTokenClaims = {
        ...outageProvider.idTokenClaims,
        ls_org_id: "ls_org_beta",
        ls_org_name: "Beta Corp",
      };
      const movedOrgRes = await refreshDevice(deviceRt);
      expect(movedOrgRes.status).toBe(401);
      expect(
        ((await movedOrgRes.json()) as { error: { details: { oauthError?: string } } }).error.details.oauthError,
      ).toBe("invalid_grant");
    } finally {
      restoreOutage();
    }
  });

  it("idempotently migrates legacy inline-refresh cookies so device approvals and concurrent tabs never reuse tokens", async () => {
    const oidcEnv = makeOidcEnv();
    const legacyRt = fakeOidc.mintRefreshToken();
    const legacySessionId = crypto.randomUUID();
    const now = Date.now();
    const sealedLegacy = await sealJson(oidcEnv, "oidc-session", {
      v: 1,
      sessionId: legacySessionId,
      sub: "ls_user_1",
      providerOrgId: "ls_org_acme",
      orgName: "Acme Engineering",
      orgSlug: null,
      name: "Ada Lovelace",
      username: null,
      email: "ada@acme.example",
      roles: ["admin"],
      // Inside the 5-minute refresh window so browser renewals trigger immediately.
      expiresAt: now + 60_000,
      refreshToken: legacyRt,
    });
    const legacyCookie = `${OIDC_SESSION_COOKIE}=${sealedLegacy}`;

    // Provision identity first (as a pre-rollout browser session would already have been provisioned).
    const preCheck = await send(oidcEnv, "/auth/me", { headers: { Cookie: legacyCookie } });
    expect(preCheck.status).toBe(200);

    // 1. Approve a device login using the legacy cookie -> migrates onto a shared UserDO grant (v2 ref).
    const startRes = await send(oidcEnv, "/oauth/device_authorization", {
      method: "POST",
      body: new URLSearchParams({
        client_id: FLAMINGO_CLI_CLIENT_ID,
        scope: "org:read data:read",
        device_name: "Legacy-approved CLI",
      }),
    });
    const device = (await startRes.json()) as DeviceAuthorizationResponse;
    expect(
      (
        await send(oidcEnv, "/oauth/device/approve", {
          method: "POST",
          headers: { Cookie: legacyCookie, Origin: APP_ORIGIN },
          body: new URLSearchParams({ user_code: device.user_code }),
        })
      ).status,
    ).toBe(200);
    const redeemRes = await send(oidcEnv, "/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: DEVICE_CODE_GRANT_TYPE,
        client_id: FLAMINGO_CLI_CLIENT_ID,
        device_code: device.device_code,
      }),
    });
    const devTokens = (await redeemRes.json()) as DeviceLoginTokenResponse;

    // 2. Device refreshes first (rotates the shared grant in UserDO).
    const devRefresh = await send(oidcEnv, "/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: FLAMINGO_CLI_CLIENT_ID,
        refresh_token: devTokens.refresh_token,
      }),
    });
    expect(devRefresh.status).toBe(200);

    // 3. Two concurrent browser tabs still carrying the legacy cookie renew -> both migrate onto the
    //    same UserDO grant and succeed without reusing the spent legacy refresh token!
    const [tab1, tab2] = await Promise.all([
      send(oidcEnv, "/auth/session", { headers: { Cookie: legacyCookie } }),
      send(oidcEnv, "/auth/session", { headers: { Cookie: legacyCookie } }),
    ]);
    expect(tab1.status).toBe(200);
    expect(tab2.status).toBe(200);
    expect(((await tab1.json()) as { authenticated: boolean }).authenticated).toBe(true);
    expect(((await tab2.json()) as { authenticated: boolean }).authenticated).toBe(true);
    expect(fakeOidc.refreshReuseViolations).toBe(0);
  });

  it("does not prime routing cache when claiming a pre-existing org slug owned by another org fails", async () => {
    const oidcEnv = makeOidcEnv();
    const orgAId = await deriveOrgId(OIDC_ISSUER, "org|org_owner_a");
    const orgBId = await deriveOrgId(OIDC_ISSUER, "org|org_stale_b");
    const userBId = await deriveUserId(OIDC_ISSUER, "user_stale_b");

    // Org A legitimately owns "contested-slug" in the lookup DO.
    await env.ORG_DO.getByName(doNames.org(orgAId)).initOrg({
      orgId: orgAId,
      name: "Owner A",
      opsLimit: 250_000,
    });
    await env.ORG_DO.getByName(doNames.org(orgAId)).setOrgSlug("contested-slug");
    expect(await env.USER_DO.getByName(doNames.orgSlug("contested-slug")).claimOrgSlug(orgAId)).toBe(true);

    // Simulate Org B still holding stale org_slug="contested-slug" in OrgDO while Org A owns the lookup DO.
    await env.ORG_DO.getByName(doNames.org(orgBId)).initOrg({
      orgId: orgBId,
      name: "Stale B",
      opsLimit: 250_000,
    });
    await env.ORG_DO.getByName(doNames.org(orgBId)).setOrgSlug("contested-slug");
    clearOrgSlugCache();

    // Provisioning Org B must NOT overwrite the isolate cache with orgBId because claimOrgSlug returns false.
    await provisionOidcIdentity(oidcEnv, {
      userId: userBId,
      orgId: orgBId,
      bouncerSub: "user_stale_b",
      bouncerOrgId: "org_stale_b",
      orgName: "Stale B",
      orgSlug: null,
      name: "Stale User",
      username: null,
      roles: ["admin"],
      permissions: [],
      issuer: OIDC_ISSUER,
      sessionId: null,
      appAdmin: false,
      impersonating: null,
      temporary: false,
      temporaryExpiresAt: null,
    });

    expect(await resolveOrgIdBySlug(oidcEnv, "contested-slug", APP_ORIGIN)).toBe(orgAId);
  });

  it("migrates legacy v1 device grants onto UserDO so JWKS outages retain rotated refresh tokens", async () => {
    const legacyV1Issuer = "https://idp.legacy-v1-outage.test";
    const legacyV1Provider = new FakeOidcProvider(legacyV1Issuer);
    const restoreV1 = legacyV1Provider.install();
    try {
      const oidcEnv = makeOidcEnv({ OIDC_ISSUER: legacyV1Issuer });
      const rt = legacyV1Provider.mintRefreshToken();
      const sealedV1 = await sealJson(oidcEnv, "device-grant", {
        v: 1,
        issuer: legacyV1Issuer,
        sub: "ls_user_1",
        providerOrgId: "ls_org_acme",
        refreshToken: rt,
      });

      const provider = getSignInProvider(oidcEnv);
      expect(provider.revalidateGrant).toBeDefined();

      // 1. Cold JWKS + HTTP 503 after token rotation -> throws UPSTREAM_UNAVAILABLE, but UserDO
      //    has already persisted the rotated refresh token under the deterministic grant ID.
      legacyV1Provider.jwksOutageMode = "http503";
      await expect(provider.revalidateGrant!(sealedV1, oidcEnv)).rejects.toMatchObject({
        code: "UPSTREAM_UNAVAILABLE",
      });

      // 2. JWKS recovers -> retrying with the SAME stored v1 sealedGrant reuses the migrated UserDO
      //    grant with its rotated refresh token (zero reuse violations!) and upgrades to v2.
      legacyV1Provider.jwksOutageMode = null;
      const upgraded = await provider.revalidateGrant!(sealedV1, oidcEnv);
      expect(upgraded).not.toBeNull();
      expect(upgraded).not.toBe(sealedV1);
      expect(legacyV1Provider.refreshReuseViolations).toBe(0);

      // 3. Subsequent refresh with the upgraded v2 grant also succeeds cleanly.
      const again = await provider.revalidateGrant!(upgraded!, oidcEnv);
      expect(again).toBe(upgraded);
      expect(legacyV1Provider.refreshReuseViolations).toBe(0);
    } finally {
      restoreV1();
    }
  });
});
