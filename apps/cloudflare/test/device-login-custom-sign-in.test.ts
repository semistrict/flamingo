import { beforeEach, describe, expect, it } from "vitest";
import {
  createId,
  DEVICE_CODE_GRANT_TYPE,
  doNames,
  FLAMINGO_CLI_CLIENT_ID,
  type DeviceAuthorizationResponse,
  type DeviceLoginTokenResponse,
} from "@flamingo/protocol";
import { handleDeviceLoginRequest, redeemDeviceLoginGrant } from "../src/api/device-login-api.ts";
import { isPersonalCredential } from "../src/auth.ts";
import type { FlamingoSession } from "../src/bouncer.ts";
import type { Env } from "../src/env.ts";
import { env } from "./env.ts";
import { APP_ORIGIN } from "./fake-bouncer.ts";

/** A deployment that signs people in with its own OAuth in place of Bouncer, and has no Bouncer key. */
const COOKIE = "acme_session=dana";
const acmeEnv = { ...env, BOUNCER_ORIGIN_SEED: undefined } as Env;

describe("device login on a site with its own sign-in", () => {
  let session: FlamingoSession;

  beforeEach(async () => {
    const orgId = createId("org");
    const userId = createId("user");
    session = {
      userId, orgId, issuer: "https://login.acme.example", bouncerSub: "dana", name: "Dana", username: "dana",
      roles: ["member"], permissions: [], bouncerOrgId: null, orgName: "Acme", appAdmin: false, sessionId: null,
      impersonating: null, temporary: false, temporaryExpiresAt: null,
    };
    await env.ORG_DO.getByName(doNames.org(orgId)).initOrg({ orgId, name: "Acme", opsLimit: 1_000 });
    await env.MEMBER_DO.getByName(doNames.member(orgId, userId)).upsertMember({
      orgId, principalId: userId, principalType: "user", roles: ["member"], siteGrants: ["*"],
    });
  });

  const post = async (path: string, params: Record<string, string>, headers: Record<string, string> = {}) => {
    const url = new URL(path, APP_ORIGIN);
    const request = new Request(url, { method: "POST", headers, body: new URLSearchParams(params) });
    const res = await handleDeviceLoginRequest(request, acmeEnv, url, async ({ headers: sent }) =>
      sent.get("Cookie") === COOKIE ? session : null,
    );
    return res!.json();
  };
  const start = () =>
    post("/oauth/device_authorization", {
      client_id: FLAMINGO_CLI_CLIENT_ID, scope: "data:read org:manage",
    }) as Promise<DeviceAuthorizationResponse>;
  const approve = (login: DeviceAuthorizationResponse, headers: Record<string, string>) =>
    post("/oauth/device/approve", { user_code: login.user_code }, { Origin: APP_ORIGIN, ...headers });
  const token = async (params: Record<string, string>) => {
    const res = await redeemDeviceLoginGrant(acmeEnv, { client_id: FLAMINGO_CLI_CLIENT_ID, ...params });
    return (await res!.json()) as DeviceLoginTokenResponse;
  };

  it("signs the CLI in as whoever that site says is signed in", async () => {
    const login = await start();
    await expect(approve(login, {})).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(approve(login, { Cookie: COOKIE, Origin: "https://evil.example" })).rejects.toMatchObject({
      code: "FORBIDDEN_SCOPE",
    });
    expect(await approve(login, { Cookie: COOKIE })).toEqual({ deviceName: "Unnamed device" });

    const tokens = await token({ grant_type: DEVICE_CODE_GRANT_TYPE, device_code: login.device_code });
    // Not org:manage: the site's session says Dana is no admin.
    expect(tokens.scope).toBe("data:read");
    const org = env.ORG_DO.getByName(doNames.org(session.orgId));
    expect(await org.verifyOAuthToken(tokens.access_token)).toMatchObject({
      orgId: session.orgId, principalId: session.userId, principalType: "user", principalName: "Dana",
    });
    const refreshed = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    expect(refreshed.access_token).not.toBe(tokens.access_token);
  });

  it("takes no issuer's access tokens for a person's own sign-in", () => {
    const jwt = (typ: string) => `${btoa(JSON.stringify({ alg: "RS256", typ }))}.${btoa("{}")}.sig`;
    expect(isPersonalCredential(jwt("JWT"))).toBe(true);
    for (const accessToken of [jwt("at+jwt"), "acme_opaque_token", `flgo_${session.orgId}_${"0".repeat(64)}`]) {
      expect(isPersonalCredential(accessToken), accessToken).toBe(false);
    }
  });
});
