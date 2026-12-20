import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { APP_ORIGIN, BOUNCER_ISSUER, fakeBouncer } from "./fake-bouncer.ts";

const enc = new TextEncoder();

async function pkceS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(verifier));
  let bin = "";
  for (const b of new Uint8Array(digest)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

interface ImpersonationFixture {
  superadminCookie: string;
  aliceCookie: string;
  asAliceCookie: string;
  aliceUserId: string;
  aliceOrgId: string;
  bouncerOrgId: string;
  impRefreshToken: string;
  restore: () => void;
}

async function setupImpersonationFixture(suffix: string): Promise<ImpersonationFixture> {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  const bouncerOrgId = `org_imp_target_${suffix}`;
  const aliceSub = `usr_alice_${suffix}`;
  const superadminSub = `usr_superadmin_${suffix}`;

  try {
    const superadminCookie = await fakeBouncer.signIn({
      id_token: fakeBouncer.signIdToken({
        sub: superadminSub,
        name: "Ramon",
        app_role: "admin",
        org_id: `org_home_${suffix}`,
        org_name: "Home Org",
        role: "admin",
        roles: ["admin"],
      }),
    });

    const aliceCookie = await fakeBouncer.signIn({
      id_token: fakeBouncer.signIdToken({
        sub: aliceSub,
        name: "Alice Target",
        app_role: "member",
        org_id: bouncerOrgId,
        org_name: "Target Org",
        role: "member",
        roles: ["member"],
      }),
    });

    const aliceMe = (await (
      await SELF.fetch(`${APP_ORIGIN}/auth/me`, { headers: { Cookie: aliceCookie } })
    ).json()) as { user: { id: string }; org: { orgId: string } };

    // Start Bouncer-native impersonation of Alice in Target Org.
    const startRes = await SELF.fetch(
      `${APP_ORIGIN}/auth/impersonate?sub=${encodeURIComponent(aliceSub)}&organization_id=${encodeURIComponent(bouncerOrgId)}&return_to=%2F`,
      { headers: { Cookie: superadminCookie }, redirect: "manual" },
    );
    expect(startRes.status).toBe(302);
    const authUrl = new URL(startRes.headers.get("Location")!);
    expect(authUrl.origin).toBe(BOUNCER_ISSUER);
    const state = authUrl.searchParams.get("state")!;
    const nonce = authUrl.searchParams.get("nonce")!;
    const stateCookie = startRes.headers.getSetCookie()[0]!.split(";")[0]!;

    const impRefreshToken = `rt_imp_${crypto.randomUUID()}`;
    fakeBouncer.userTokens = {
      access_token: "bnc_imp_access",
      refresh_token: impRefreshToken,
      id_token: fakeBouncer.signIdToken({
        sub: aliceSub,
        name: "Alice Target",
        nonce,
        app_role: "member",
        org_id: bouncerOrgId,
        org_name: "Target Org",
        role: "member",
        roles: ["member"],
        act: { sub: superadminSub, app_role: "admin" },
      }),
    };

    const cbRes = await SELF.fetch(
      `${APP_ORIGIN}/auth/callback?code=imp_code_${suffix}&state=${encodeURIComponent(state)}`,
      {
        headers: { Cookie: `${superadminCookie}; ${stateCookie}` },
        redirect: "manual",
      },
    );
    expect(cbRes.status).toBe(302);
    const impCookie = cbRes.headers
      .getSetCookie()
      .find((c) => c.startsWith("__Host-bouncer_impersonation="))!
      .split(";")[0]!;
    const asAliceCookie = `${superadminCookie}; ${impCookie}`;

    return {
      superadminCookie,
      aliceCookie,
      asAliceCookie,
      aliceUserId: aliceMe.user.id,
      aliceOrgId: aliceMe.org.orgId,
      bouncerOrgId,
      impRefreshToken,
      restore,
    };
  } catch (err) {
    restore();
    throw err;
  }
}

describe("Wave 38A — H1: Block impersonating admins from minting persistent credentials", () => {
  it("blocks POST /api/console/api-keys while impersonating and still allows non-impersonated sessions", async () => {
    const fx = await setupImpersonationFixture("apikeys");
    try {
      const impRes = await SELF.fetch(`${APP_ORIGIN}/api/console/api-keys`, {
        method: "POST",
        headers: {
          Cookie: fx.asAliceCookie,
          Origin: APP_ORIGIN,
          "Sec-Fetch-Site": "same-origin",
        },
      });
      expect(impRes.status).toBe(403);
      const impBody = (await impRes.json()) as {
        error: { code: string; message: string; hint?: string };
      };
      expect(impBody.error.code).toBe("FORBIDDEN_SCOPE");
      expect(impBody.error.hint).toBe("Stop impersonating first.");

      // Non-impersonated target user can still mint their own API key.
      const aliceRes = await SELF.fetch(`${APP_ORIGIN}/api/console/api-keys`, {
        method: "POST",
        headers: {
          Cookie: fx.aliceCookie,
          Origin: APP_ORIGIN,
          "Sec-Fetch-Site": "same-origin",
        },
      });
      expect(aliceRes.status).toBe(201);
      const aliceKey = (await aliceRes.json()) as { apiKey?: string };
      expect(aliceKey.apiKey?.startsWith(`flg_${fx.aliceOrgId}_`)).toBe(true);

      // Stopping impersonation restores admin ability to mint keys for themselves.
      const stopRes = await SELF.fetch(`${APP_ORIGIN}/auth/impersonate/stop`, {
        method: "POST",
        headers: { Cookie: fx.asAliceCookie, Origin: APP_ORIGIN },
      });
      expect(stopRes.status).toBe(200);

      const adminRes = await SELF.fetch(`${APP_ORIGIN}/api/console/api-keys`, {
        method: "POST",
        headers: {
          Cookie: fx.superadminCookie,
          Origin: APP_ORIGIN,
          "Sec-Fetch-Site": "same-origin",
        },
      });
      expect(adminRes.status).toBe(201);
    } finally {
      fx.restore();
    }
  });

  it("blocks POST /api/console/agents and POST /api/console/agents/:id/token while impersonating", async () => {
    const fx = await setupImpersonationFixture("agents");
    try {
      const agentAtJwt = fakeBouncer.signAccessToken({
        sub: "agt_cli_imp_1",
        client_id: "cli_imp_1",
        jti: "at_imp_agent_1",
        actor_type: "agent",
        role: "member",
        roles: ["member"],
        permissions: ["org:read", "data:read", "data:write"],
        agent_kind: "coding",
        agent_name: "target-bot",
        org_id: fx.bouncerOrgId,
        org_name: "Target Org",
        scope: "org:read data:read data:write",
      });

      const staticClient = (extra: Record<string, unknown> = {}) => ({
        client_id: "cli_imp_1",
        client_name: "target-bot",
        client_type: "confidential",
        org_id: fx.bouncerOrgId,
        token_endpoint_auth_method: "client_secret_post",
        client_secret_prefix: "bcs_1234",
        grant_types: ["client_credentials"],
        scopes: ["org:read", "data:read", "data:write"],
        scope: "org:read data:read data:write",
        allowed_resources: [`${APP_ORIGIN}/mcp`, APP_ORIGIN],
        role: "member",
        roles: ["member"],
        permissions: ["org:read", "data:read", "data:write"],
        agent_name: "target-bot",
        agent_kind: "coding",
        created_at: Date.now(),
        updated_at: Date.now(),
        ...extra,
      });

      fakeBouncer.agentTokens = {
        access_token: agentAtJwt,
        scope: "org:read data:read data:write",
      };
      fakeBouncer.onApi("POST", "/api/v1/clients", () =>
        Response.json(staticClient({ client_secret: "bcs_secret_initial" }), { status: 201 }),
      );
      fakeBouncer.onApi("PATCH", "/api/v1/clients/cli_imp_1", () =>
        Response.json(staticClient({ client_secret_prefix: "bcs_5678", client_secret: "bcs_secret_rotated" })),
      );

      const apiCallsBefore = fakeBouncer.apiCalls.length;
      const tokenReqsBefore = fakeBouncer.tokenRequests.length;

      // 1. Registering an agent while impersonating -> 403 FORBIDDEN_SCOPE
      const createRes = await SELF.fetch(`${APP_ORIGIN}/api/console/agents`, {
        method: "POST",
        headers: {
          Cookie: fx.asAliceCookie,
          Origin: APP_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "target-bot", kind: "coding", scopes: ["*"] }),
      });
      expect(createRes.status).toBe(403);
      const createBody = (await createRes.json()) as { error: { code: string; hint?: string } };
      expect(createBody.error.code).toBe("FORBIDDEN_SCOPE");
      expect(createBody.error.hint).toBe("Stop impersonating first.");

      // 2. Rotating & minting an agent token while impersonating -> 403 FORBIDDEN_SCOPE
      const rotateRes = await SELF.fetch(`${APP_ORIGIN}/api/console/agents/cli_imp_1/token`, {
        method: "POST",
        headers: {
          Cookie: fx.asAliceCookie,
          Origin: APP_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ rotate: true }),
      });
      expect(rotateRes.status).toBe(403);
      const rotateBody = (await rotateRes.json()) as { error: { code: string; hint?: string } };
      expect(rotateBody.error.code).toBe("FORBIDDEN_SCOPE");
      expect(rotateBody.error.hint).toBe("Stop impersonating first.");

      // 3. Minting an agent token with an existing clientSecret while impersonating -> 403 FORBIDDEN_SCOPE
      const mintRes = await SELF.fetch(`${APP_ORIGIN}/api/console/agents/cli_imp_1/token`, {
        method: "POST",
        headers: {
          Cookie: fx.asAliceCookie,
          Origin: APP_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ clientSecret: "bcs_secret_initial" }),
      });
      expect(mintRes.status).toBe(403);
      const mintBody = (await mintRes.json()) as { error: { code: string; hint?: string } };
      expect(mintBody.error.code).toBe("FORBIDDEN_SCOPE");
      expect(mintBody.error.hint).toBe("Stop impersonating first.");

      // Neither Bouncer management API nor Bouncer /oauth/token should have been called.
      expect(fakeBouncer.apiCalls.length).toBe(apiCallsBefore);
      expect(fakeBouncer.tokenRequests.length).toBe(tokenReqsBefore);

      // Positive control: non-impersonated Alice can still register an agent and rotate its token.
      const aliceCreateRes = await SELF.fetch(`${APP_ORIGIN}/api/console/agents`, {
        method: "POST",
        headers: {
          Cookie: fx.aliceCookie,
          Origin: APP_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "target-bot", kind: "coding", scopes: ["*"] }),
      });
      expect(aliceCreateRes.status).toBe(201);

      const aliceRotateRes = await SELF.fetch(`${APP_ORIGIN}/api/console/agents/cli_imp_1/token`, {
        method: "POST",
        headers: {
          Cookie: fx.aliceCookie,
          Origin: APP_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ rotate: true }),
      });
      expect(aliceRotateRes.status).toBe(200);
    } finally {
      fx.restore();
    }
  });

  it("blocks POST /oauth/authorize for impersonating browser sessions and impersonated bearer tokens, and warns/disables consent UI", async () => {
    const fx = await setupImpersonationFixture("oauth");
    try {
      const regRes = await SELF.fetch(`${APP_ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          org_id: fx.aliceOrgId,
          client_name: "Persistent MCP Client",
          redirect_uris: ["https://client.example/callback"],
          scope: "org:read data:read",
        }),
      });
      expect(regRes.status).toBe(201);
      const client = (await regRes.json()) as { client_id: string };

      const codeVerifier = "flamingo_wave38a_pkce_verifier_secret_value_0123456789";
      const codeChallenge = await pkceS256(codeVerifier);

      const basePayload = {
        org_id: fx.aliceOrgId,
        client_id: client.client_id,
        redirect_uri: "https://client.example/callback",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        scope: "org:read",
        state: "st_imp",
      };

      // 1. Impersonating browser session -> 403 FORBIDDEN_SCOPE
      const sessionAuthRes = await SELF.fetch(`${APP_ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: {
          Cookie: fx.asAliceCookie,
          Origin: APP_ORIGIN,
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(basePayload),
      });
      expect(sessionAuthRes.status).toBe(403);
      const sessionAuthBody = (await sessionAuthRes.json()) as {
        error: { code: string; message: string; hint?: string };
      };
      expect(sessionAuthBody.error.code).toBe("FORBIDDEN_SCOPE");
      expect(sessionAuthBody.error.message).toBe("Cannot approve OAuth authorization while impersonating.");
      expect(sessionAuthBody.error.hint).toBe("Stop impersonating first.");

      // 2. Impersonated Bouncer at+jwt bearer token (act claim) -> 403 FORBIDDEN_SCOPE
      const impAtJwt = fakeBouncer.signAccessToken({
        sub: "usr_alice_oauth",
        client_id: APP_ORIGIN,
        jti: "at_imp_user_1",
        org_id: fx.bouncerOrgId,
        org_name: "Target Org",
        role: "member",
        roles: ["member"],
        scope: "openid org:read data:read",
        act: { sub: "usr_superadmin_oauth", app_role: "admin" },
      });
      const atJwtRes = await SELF.fetch(`${APP_ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${impAtJwt}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(basePayload),
      });
      expect(atJwtRes.status).toBe(403);
      const atJwtBody = (await atJwtRes.json()) as {
        error: { code: string; message: string; hint?: string };
      };
      expect(atJwtBody.error.code).toBe("FORBIDDEN_SCOPE");
      expect(atJwtBody.error.message).toBe("Cannot approve OAuth authorization while impersonating.");
      expect(atJwtBody.error.hint).toBe("Stop impersonating first.");

      // 3. Impersonated opaque Bouncer access token passed via user_token -> 403 FORBIDDEN_SCOPE
      const impOpaqueToken = fakeBouncer.issueOpaqueAccessToken({
        sub: "usr_alice_oauth",
        client_id: APP_ORIGIN,
        org_id: fx.bouncerOrgId,
        org_name: "Target Org",
        role: "member",
        roles: ["member"],
        scope: "openid org:read data:read",
        act: { sub: "usr_superadmin_oauth", app_role: "admin" },
      });
      const opaqueRes = await SELF.fetch(`${APP_ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ ...basePayload, user_token: impOpaqueToken }),
      });
      expect(opaqueRes.status).toBe(403);
      const opaqueBody = (await opaqueRes.json()) as {
        error: { code: string; message: string; hint?: string };
      };
      expect(opaqueBody.error.code).toBe("FORBIDDEN_SCOPE");
      expect(opaqueBody.error.message).toBe("Cannot approve OAuth authorization while impersonating.");
      expect(opaqueBody.error.hint).toBe("Stop impersonating first.");

      // 4. Impersonated Bouncer ID token (act claim) -> 403 FORBIDDEN_SCOPE
      const impIdToken = fakeBouncer.signIdToken({
        sub: "usr_alice_oauth",
        name: "Alice Target",
        org_id: fx.bouncerOrgId,
        org_name: "Target Org",
        role: "member",
        roles: ["member"],
        act: { sub: "usr_superadmin_oauth", app_role: "admin" },
      });
      const idTokRes = await SELF.fetch(`${APP_ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${impIdToken}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(basePayload),
      });
      expect(idTokRes.status).toBe(403);
      const idTokBody = (await idTokRes.json()) as {
        error: { code: string; message: string; hint?: string };
      };
      expect(idTokBody.error.code).toBe("FORBIDDEN_SCOPE");
      expect(idTokBody.error.message).toBe("Cannot approve OAuth authorization while impersonating.");
      expect(idTokBody.error.hint).toBe("Stop impersonating first.");

      // 5. Consent UI SSR: impersonating session sees warning notice and disabled Approve button
      const consentUrl =
        `${APP_ORIGIN}/oauth/authorize?org_id=${encodeURIComponent(fx.aliceOrgId)}` +
        `&client_id=${encodeURIComponent(client.client_id)}` +
        `&redirect_uri=${encodeURIComponent("https://client.example/callback")}` +
        `&scope=${encodeURIComponent("org:read")}` +
        `&code_challenge=${encodeURIComponent(codeChallenge)}` +
        `&code_challenge_method=S256`;

      const impConsentRes = await SELF.fetch(consentUrl, {
        headers: { Cookie: fx.asAliceCookie },
      });
      expect(impConsentRes.status).toBe(200);
      const impConsentHtml = await impConsentRes.text();
      expect(impConsentHtml).toContain("OAuth consent cannot be approved while impersonating");
      expect(impConsentHtml).toMatch(/<button[^>]*\sdisabled(?:=""|(?=[\s>]))[^>]*><span>Approve MCP Access<\/span>/);

      // 6. Positive control: non-impersonated Alice sees enabled Approve button without warning and can approve + exchange code
      const normalConsentRes = await SELF.fetch(consentUrl, {
        headers: { Cookie: fx.aliceCookie },
      });
      expect(normalConsentRes.status).toBe(200);
      const normalConsentHtml = await normalConsentRes.text();
      expect(normalConsentHtml).not.toContain("OAuth consent cannot be approved while impersonating");
      expect(normalConsentHtml).not.toMatch(/<button[^>]*\sdisabled(?:=""|(?=[\s>]))[^>]*><span>Approve MCP Access<\/span>/);

      const normalAuthRes = await SELF.fetch(`${APP_ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: {
          Cookie: fx.aliceCookie,
          Origin: APP_ORIGIN,
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(basePayload),
      });
      expect(normalAuthRes.status).toBe(200);
      const { code } = (await normalAuthRes.json()) as { code: string };

      const tokenRes = await SELF.fetch(`${APP_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          org_id: fx.aliceOrgId,
          client_id: client.client_id,
          redirect_uri: "https://client.example/callback",
          code,
          code_verifier: codeVerifier,
        }),
      });
      expect(tokenRes.status).toBe(200);
      const tokenBody = (await tokenRes.json()) as { access_token: string };
      expect(tokenBody.access_token.startsWith(`flgo_${fx.aliceOrgId}_`)).toBe(true);

      // Non-impersonated Bouncer at+jwt bearer token (no act claim) can still approve OAuth consent.
      const normalAtJwt = fakeBouncer.signAccessToken({
        sub: "usr_alice_oauth",
        client_id: APP_ORIGIN,
        jti: "at_normal_user_1",
        org_id: fx.bouncerOrgId,
        org_name: "Target Org",
        role: "member",
        roles: ["member"],
        scope: "openid org:read data:read",
      });
      const normalBearerRes = await SELF.fetch(`${APP_ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${normalAtJwt}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(basePayload),
      });
      expect(normalBearerRes.status).toBe(200);
    } finally {
      fx.restore();
    }
  });

  it("blocks POST /api/console/orgs/invitations while impersonating so an impersonator cannot invite themselves as org admin (M-1)", async () => {
    const fx = await setupImpersonationFixture("invites");
    try {
      fakeBouncer.onApi("POST", `/api/v1/orgs/${fx.bouncerOrgId}/invitations`, () =>
        Response.json(
          {
            id: "inv_imp_1",
            email: "admin-attacker@example.com",
            role_slugs: ["admin"],
            status: "pending",
            created_at: Date.now(),
          },
          { status: 201 },
        ),
      );
      const apiCallsBefore = fakeBouncer.apiCalls.length;

      const blockedRes = await SELF.fetch(`${APP_ORIGIN}/api/console/orgs/invitations`, {
        method: "POST",
        headers: {
          Cookie: fx.asAliceCookie,
          Origin: APP_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email: "admin-attacker@example.com", role: "admin" }),
      });
      expect(blockedRes.status).toBe(403);
      const blockedBody = (await blockedRes.json()) as { error: { code: string; hint?: string } };
      expect(blockedBody.error.code).toBe("FORBIDDEN_SCOPE");
      expect(blockedBody.error.hint).toBe("Stop impersonating first.");
      expect(fakeBouncer.apiCalls.length).toBe(apiCallsBefore);

      // Positive control: non-impersonated Alice can still send an org invitation.
      const allowedRes = await SELF.fetch(`${APP_ORIGIN}/api/console/orgs/invitations`, {
        method: "POST",
        headers: {
          Cookie: fx.aliceCookie,
          Origin: APP_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email: "coworker@example.com", role: "member" }),
      });
      expect(allowedRes.status).toBe(201);
    } finally {
      fx.restore();
    }
  });
});
